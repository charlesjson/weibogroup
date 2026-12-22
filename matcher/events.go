package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"sync"
	"time"

	"github.com/lib/pq"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
	"weibogroup/internal/pgnotify"
)

const defaultRuleCacheTTL = 5 * time.Second

type cachedOwnerRules struct {
	rules     []rule
	fetchedAt time.Time
}

type ruleCache struct {
	mu      sync.RWMutex
	ttl     time.Duration
	wake    <-chan struct{}
	entries map[string]cachedOwnerRules
	nowFn   func() time.Time
}

func newRuleCache(ttl time.Duration, wake <-chan struct{}) *ruleCache {
	if ttl <= 0 {
		ttl = defaultRuleCacheTTL
	}
	return &ruleCache{
		ttl:     ttl,
		wake:    wake,
		entries: make(map[string]cachedOwnerRules),
		nowFn:   time.Now,
	}
}

func (rc *ruleCache) now() time.Time {
	if rc.nowFn != nil {
		return rc.nowFn()
	}
	return time.Now()
}

func (rc *ruleCache) drainInvalidation() {
	if rc == nil || rc.wake == nil {
		return
	}
	invalidated := false
	for {
		select {
		case <-rc.wake:
			invalidated = true
		default:
			if invalidated {
				rc.invalidateAll()
			}
			return
		}
	}
}

func (rc *ruleCache) invalidateAll() {
	if rc == nil {
		return
	}
	rc.mu.Lock()
	clear(rc.entries)
	rc.mu.Unlock()
}

func (rc *ruleCache) invalidateOwner(owner string) {
	if rc == nil {
		return
	}
	rc.mu.Lock()
	delete(rc.entries, owner)
	rc.mu.Unlock()
}

func (rc *ruleCache) get(owner string) ([]rule, bool) {
	if rc == nil {
		return nil, false
	}
	rc.drainInvalidation()
	rc.mu.RLock()
	entry, ok := rc.entries[owner]
	rc.mu.RUnlock()
	if !ok {
		return nil, false
	}
	if rc.now().Sub(entry.fetchedAt) >= rc.ttl {
		return nil, false
	}
	return entry.rules, true
}

func (rc *ruleCache) set(owner string, rules []rule) {
	if rc == nil {
		return
	}
	rc.mu.Lock()
	rc.entries[owner] = cachedOwnerRules{
		rules:     rules,
		fetchedAt: rc.now(),
	}
	rc.mu.Unlock()
}

type worker struct {
	db    *gorm.DB
	zone  *time.Location
	regex *regexEngine
	rules *ruleCache
}

type claim struct {
	ID                int            `gorm:"column:id"`
	At                int64          `gorm:"column:claimed_at"`
	CreatedAt         int64          `gorm:"column:created_at"`
	Priority          int16          `gorm:"column:priority"`
	AccountID         string         `gorm:"column:account_id"`
	GroupID           string         `gorm:"column:group_id"`
	MessageID         string         `gorm:"column:message_id"`
	Source            string         `gorm:"column:source"`
	PayloadJSON       string         `gorm:"column:payload_json"`
	OwnerUserID       *string        `gorm:"column:owner_user_id"`
	HasMessage        bool           `gorm:"column:has_message"`
	IsDeleted         int            `gorm:"column:is_deleted"`
	RecallPlaceholder int            `gorm:"column:recall_placeholder"`
	MessageTypes      pq.StringArray `gorm:"column:message_types;type:text[]"`
}

const claimEventsSQL = `
WITH claimed AS (
	SELECT id
	FROM alert_events
	WHERE status IN ('pending', 'processing')
	  AND (status = 'pending' OR claimed_at <= extract(epoch from now())::int - 300)
	ORDER BY priority DESC, id ASC
	LIMIT 100
	FOR UPDATE SKIP LOCKED
), updated AS (
	UPDATE alert_events AS a
	SET status = 'processing',
	    claimed_at = extract(epoch from now())::int
	FROM claimed
	WHERE a.id = claimed.id
	RETURNING a.id, a.claimed_at, a.created_at, a.priority, a.account_id, a.group_id, a.message_id, a.source, a.payload_json
)
SELECT
	u.id,
	u.claimed_at,
	u.created_at,
	u.priority,
	u.account_id,
	u.group_id,
	u.message_id,
	u.source,
	u.payload_json,
	acc.owner_user_id,
	(m.message_id IS NOT NULL) AS has_message,
	coalesce(m.is_deleted, 0) AS is_deleted,
	coalesce(m.recall_placeholder, 0) AS recall_placeholder,
	m.message_types
FROM updated AS u
LEFT JOIN accounts AS acc ON acc.account_id = u.account_id
LEFT JOIN messages AS m ON m.account_id = u.account_id AND m.group_id = u.group_id AND m.message_id = u.message_id
ORDER BY u.priority DESC, u.id ASC`

func claimIsUrgent(c claim) bool {
	return c.Priority > 0 || slices.Contains([]string(c.MessageTypes), "red_envelope")
}

func orderClaimsForBatch(claims []claim) {
	slices.SortStableFunc(claims, func(a, b claim) int {
		au, bu := claimIsUrgent(a), claimIsUrgent(b)
		if au != bu {
			if au {
				return -1
			}
			return 1
		}
		if a.Priority != b.Priority {
			if a.Priority > b.Priority {
				return -1
			}
			return 1
		}
		return a.ID - b.ID
	})
}

func (w *worker) claimEvents(ctx context.Context) ([]claim, error) {
	var claims []claim
	if err := w.db.WithContext(ctx).Raw(claimEventsSQL).Scan(&claims).Error; err != nil {
		return nil, err
	}
	orderClaimsForBatch(claims)
	return claims, nil
}

func canFastRejectClaim(c claim, rules []rule, regex *regexEngine) bool {
	if !c.HasMessage || c.IsDeleted != 0 || c.RecallPlaceholder != 0 || c.OwnerUserID == nil || len(c.MessageTypes) == 0 {
		return false
	}
	p, payloadOK := parsePayloadOK(c.PayloadJSON)
	if !payloadOK {
		return false
	}
	p.MessageTypes = []string(c.MessageTypes)
	if p.Content == "" && !hasNonTextMessageType(p.MessageTypes) {
		return false
	}
	e := event{
		ID:      c.ID,
		Account: c.AccountID,
		Group:   c.GroupID,
		Message: c.MessageID,
		Source:  c.Source,
		Owner:   *c.OwnerUserID,
	}
	return !anyRuleMatches(rules, e, p, regex)
}

func fastRejectDoneQuery(db *gorm.DB, rejected []claim) *gorm.DB {
	tuples := make([][]any, len(rejected))
	for i, c := range rejected {
		tuples[i] = []any{c.ID, c.At}
	}
	return db.Model(&models.AlertEvent{}).
		Where("status = ? AND (id, claimed_at) IN ?", "processing", tuples).
		Updates(map[string]any{
			"status":       "done",
			"error":        nil,
			"processed_at": models.NowEpochExpr(),
		})
}

func (w *worker) markFastRejectedDone(ctx context.Context, rejected []claim) error {
	if len(rejected) == 0 {
		return nil
	}
	return fastRejectDoneQuery(w.db.WithContext(ctx), rejected).Error
}

func (w *worker) processEventWithRetry(ctx context.Context, c claim, claimMS int64) {
	if err := w.process(ctx, c, false, claimMS); err != nil && ctx.Err() == nil {
		// Retry with a fresh transaction and fresh rules after concurrent edits.
		if w.rules != nil {
			if c.OwnerUserID != nil {
				w.rules.invalidateOwner(*c.OwnerUserID)
			} else {
				w.rules.invalidateAll()
			}
		}
		if err = w.process(ctx, c, true, claimMS); err != nil {
			logFailure("process event", c.ID, err)
		}
	}
}

func (w *worker) processBatch(ctx context.Context, claims []claim, claimMS int64) error {
	var fastRejects []claim
	for _, c := range claims {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if c.HasMessage && c.IsDeleted == 0 && c.RecallPlaceholder == 0 && c.OwnerUserID != nil && len(c.MessageTypes) > 0 {
			rules, err := w.loadRulesForOwner(ctx, w.db, *c.OwnerUserID, false)
			if err == nil && canFastRejectClaim(c, rules, w.regex) {
				fastRejects = append(fastRejects, c)
				continue
			}
		}
		w.processEventWithRetry(ctx, c, claimMS)
	}
	if len(fastRejects) > 0 && ctx.Err() == nil {
		if err := w.markFastRejectedDone(ctx, fastRejects); err != nil && ctx.Err() == nil {
			logFailure("fast-reject batch", 0, err)
		}
	}
	return ctx.Err()
}

func (w *worker) tick(ctx context.Context) (bool, error) {
	const maxBatchesPerTick = 50
	for batch := 0; batch < maxBatchesPerTick; batch++ {
		if ctx.Err() != nil {
			return false, ctx.Err()
		}
		claimStart := time.Now()
		claims, err := w.claimEvents(ctx)
		if err != nil {
			return false, err
		}
		claimMS := time.Since(claimStart).Milliseconds()
		if len(claims) == 0 {
			return false, nil
		}
		slog.Info("matcher claimed events", "count", len(claims), "claim_ms", claimMS)
		if err := w.processBatch(ctx, claims, claimMS); err != nil {
			return false, err
		}
		if len(claims) < 100 {
			return false, nil
		}
	}
	return true, nil
}

type matchStats struct {
	matchedRules int
	pushJobs     int
	maxPriority  int16
}

func (w *worker) process(ctx context.Context, c claim, bypassCache bool, claimMS int64) error {
	processStart := time.Now()
	var (
		stats          matchStats
		eventGroupID   = c.GroupID
		eventMessageID = c.MessageID
		eventCreatedAt = c.CreatedAt
		eventPriority  = c.Priority
	)
	err := w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// Match ingestion's lock order (message before outbox) and revalidate
		// deletion through the same transaction as the destination insert.
		var msgMeta struct {
			IsDeleted         int            `gorm:"column:is_deleted"`
			RecallPlaceholder int            `gorm:"column:recall_placeholder"`
			MessageTypes      pq.StringArray `gorm:"column:message_types;type:text[]"`
		}
		if err := tx.Table("messages AS m").
			Select("m.is_deleted, m.recall_placeholder, m.message_types").
			Joins("JOIN alert_events a USING(account_id,group_id,message_id)").Where("a.id=?", c.ID).
			Clauses(clause.Locking{Strength: "SHARE", Table: clause.Table{Name: "m"}}).Limit(1).Find(&msgMeta).Error; err != nil {
			return err
		}
		var row struct {
			ID          int     `gorm:"column:id"`
			AccountID   string  `gorm:"column:account_id"`
			GroupID     string  `gorm:"column:group_id"`
			MessageID   string  `gorm:"column:message_id"`
			Source      string  `gorm:"column:source"`
			PayloadJSON string  `gorm:"column:payload_json"`
			CreatedAt   int64   `gorm:"column:created_at"`
			Priority    int16   `gorm:"column:priority"`
			OwnerUserID *string `gorm:"column:owner_user_id"`
		}
		res := tx.Table("alert_events AS a").
			Select("a.id, a.account_id, a.group_id, a.message_id, a.source, a.payload_json, a.created_at, a.priority, u.owner_user_id").
			Joins("LEFT JOIN accounts AS u ON u.account_id = a.account_id").
			Clauses(clause.Locking{Strength: "UPDATE", Table: clause.Table{Name: "a"}}).
			Where("a.id = ? AND a.status = ? AND a.claimed_at = ?", c.ID, "processing", c.At).
			Limit(1).
			Scan(&row)
		if res.Error != nil || res.RowsAffected == 0 {
			return res.Error
		}
		eventGroupID = row.GroupID
		eventMessageID = row.MessageID
		if row.CreatedAt > 0 {
			eventCreatedAt = row.CreatedAt
		}
		if row.Priority > eventPriority {
			eventPriority = row.Priority
		}
		e := event{
			ID:      row.ID,
			Account: row.AccountID,
			Group:   row.GroupID,
			Message: row.MessageID,
			Source:  row.Source,
		}
		if row.OwnerUserID != nil {
			e.Owner = *row.OwnerUserID
		}
		if msgMeta.IsDeleted != 0 {
			return tx.Model(&models.AlertEvent{}).Where("id=?", c.ID).
				Updates(map[string]any{"status": "suppressed-deleted", "claimed_at": nil, "processed_at": models.NowEpochExpr()}).Error
		}
		p, payloadOK := parsePayloadOK(row.PayloadJSON)
		if len(msgMeta.MessageTypes) > 0 {
			p.MessageTypes = []string(msgMeta.MessageTypes)
		} else {
			var fallbackMeta struct {
				MediaType   *int   `gorm:"column:media_type"`
				MessageType *int   `gorm:"column:message_type"`
				SubType     *int   `gorm:"column:sub_type"`
				IsSystem    int    `gorm:"column:is_system"`
				IsRecalled  int    `gorm:"column:is_recalled"`
				MessageKind string `gorm:"column:message_kind"`
				RawJSON     []byte `gorm:"column:raw_json"`
			}
			if err := tx.Table("messages").
				Select("media_type, message_type, sub_type, is_system, is_recalled, message_kind, raw_json").
				Where("account_id = ? AND group_id = ? AND message_id = ?", e.Account, e.Group, e.Message).
				Take(&fallbackMeta).Error; err != nil {
				return err
			}
			var hasAudioAsset bool
			if row.OwnerUserID != nil && payloadOK && msgMeta.RecallPlaceholder == 0 && (fallbackMeta.MediaType == nil || *fallbackMeta.MediaType == 0) {
				rules, err := w.loadRulesForOwner(ctx, tx, e.Owner, bypassCache)
				if err != nil {
					return err
				}
				if ownerWatchesAudio(rules) {
					hasAudioAsset, err = hasMessageAudioAsset(ctx, tx, e.Account, e.Group, e.Message)
					if err != nil {
						return err
					}
				}
			}
			p.MessageTypes = classifyMessageTypes(
				fallbackMeta.MediaType,
				fallbackMeta.MessageType,
				fallbackMeta.SubType,
				fallbackMeta.IsSystem,
				fallbackMeta.IsRecalled,
				fallbackMeta.MessageKind,
				p.Content,
				fallbackMeta.RawJSON,
				hasAudioAsset,
			)
		}
		var reason string
		switch {
		case !payloadOK || msgMeta.RecallPlaceholder != 0 || (p.Content == "" && !hasNonTextMessageType(p.MessageTypes)):
			reason = "invalid alert payload"
		case row.OwnerUserID == nil:
			reason = "alert account owner is missing"
		default:
			var err error
			stats, err = w.matchEvent(ctx, tx, e, p, bypassCache)
			if err != nil {
				return err
			}
		}
		status := "done"
		var errPtr *string
		if reason != "" {
			status = "dead"
			errPtr = &reason
		}
		return tx.Model(&models.AlertEvent{}).
			Where("id = ?", c.ID).
			Updates(map[string]any{
				"status":       status,
				"error":        errPtr,
				"processed_at": models.NowEpochExpr(),
			}).Error
	})
	if err != nil {
		return err
	}
	if stats.matchedRules > 0 {
		priority := eventPriority
		if stats.maxPriority > priority {
			priority = stats.maxPriority
		}
		var eventAgeMS int64
		if eventCreatedAt > 0 {
			eventAgeMS = max(int64(0), time.Now().UnixMilli()-eventCreatedAt*1000)
		}
		slog.Info("matcher delivered alert",
			"alert_event_id", c.ID,
			"group_id", eventGroupID,
			"message_id", eventMessageID,
			"priority", priority,
			"matched_rules", stats.matchedRules,
			"push_jobs", stats.pushJobs,
			"claim_ms", claimMS,
			"match_deliver_ms", time.Since(processStart).Milliseconds(),
			"event_age_ms", eventAgeMS,
		)
	}
	return nil
}

func decodeStringList(raw []byte) []string {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	dec.UseNumber()
	var items []any
	if dec.Decode(&items) != nil {
		return nil
	}
	out := make([]string, 0, len(items))
	for _, item := range items {
		if item != nil {
			out = append(out, fmt.Sprint(item))
		}
	}
	return clean(out)
}

func decodeStrategy(raw []byte) (strategy, error) {
	if len(bytes.TrimSpace(raw)) == 0 {
		return nil, nil
	}
	var p strategy
	if err := json.Unmarshal(raw, &p); err != nil {
		return nil, err
	}
	return p, nil
}

func loadRules(ctx context.Context, tx *gorm.DB, owner string) ([]rule, error) {
	var rows []struct {
		ID                int    `gorm:"column:id"`
		MatchType         string `gorm:"column:match_type"`
		Keywords          []byte `gorm:"column:keywords"`
		MessageTypes      []byte `gorm:"column:message_types"`
		SourceAccounts    []byte `gorm:"column:source_accounts"`
		SourceGroups      []byte `gorm:"column:source_groups"`
		SourceSenderUIDs  []byte `gorm:"column:source_sender_uids"`
		SourceSenderNames []byte `gorm:"column:source_sender_names"`
		IngestSources     []byte `gorm:"column:ingest_sources"`
	}
	if err := tx.WithContext(ctx).Model(&models.MonitorRule{}).
		Select("id, match_type, keywords, message_types, source_accounts, source_groups, source_sender_uids, source_sender_names, ingest_sources").
		Where("enabled = 1 AND owner_user_id = ?", owner).
		Order("created_at DESC, id DESC").
		Scan(&rows).Error; err != nil {
		return nil, err
	}
	rules := make([]rule, 0, len(rows))
	for _, row := range rows {
		r := rule{ID: row.ID, MatchType: row.MatchType}
		fields := [7][]byte{row.Keywords, row.MessageTypes, row.SourceAccounts, row.SourceGroups, row.SourceSenderUIDs, row.SourceSenderNames, row.IngestSources}
		for i, target := range []*[]string{&r.Keywords, &r.MessageTypes, &r.SourceAccounts, &r.SourceGroups, &r.SourceSenderUids, &r.SourceSenderNames, &r.IngestSources} {
			*target = decodeStringList(fields[i])
		}
		r.prepare()
		rules = append(rules, r)
	}
	sortRulesByPriority(rules)
	return rules, nil
}

func (w *worker) loadRulesForOwner(ctx context.Context, db *gorm.DB, owner string, bypassCache bool) ([]rule, error) {
	if !bypassCache && w.rules != nil {
		if rules, ok := w.rules.get(owner); ok {
			return rules, nil
		}
	}
	rules, err := loadRules(ctx, db, owner)
	if err != nil {
		return nil, err
	}
	if w.rules != nil {
		w.rules.set(owner, rules)
	}
	return rules, nil
}

func ownerWatchesAudio(rules []rule) bool {
	for _, r := range rules {
		if slices.Contains(r.lowerMessageTypes, "audio") || slices.Contains(r.MessageTypes, "audio") {
			return true
		}
	}
	return false
}

func hasMessageAudioAsset(ctx context.Context, tx *gorm.DB, accountID, groupID, messageID string) (bool, error) {
	var found int
	err := tx.WithContext(ctx).
		Model(&models.MessageAsset{}).
		Select("1").
		Where("account_id = ? AND group_id = ? AND message_id = ?", accountID, groupID, messageID).
		Where("(asset_type = 'audio' OR (asset_type = 'fid' AND title = '__weibo_audio__'))").
		Limit(1).
		Find(&found).Error
	if err != nil {
		return false, err
	}
	return found == 1, nil
}

func pushJobPriority(msgTypes []string, r rule) int16 {
	if slices.Contains(msgTypes, "red_envelope") || r.targetsRedEnvelope() {
		return models.PriorityUrgent
	}
	return models.PriorityNormal
}

func (w *worker) matchEvent(ctx context.Context, tx *gorm.DB, e event, p payload, bypassCache bool) (matchStats, error) {
	rules, err := w.loadRulesForOwner(ctx, tx, e.Owner, bypassCache)
	if err != nil {
		return matchStats{}, err
	}
	var stats matchStats
	for _, r := range rules {
		keywords, matchedTypes, matched := r.matchWithTypes(e, p, w.regex)
		if !matched {
			continue
		}
		stats.matchedRules++
		if prio := pushJobPriority(p.MessageTypes, r); prio > stats.maxPriority {
			stats.maxPriority = prio
		}
		hits := keywords
		source := "keyword"
		if len(hits) == 0 && len(matchedTypes) > 0 {
			hits = make([]string, len(matchedTypes))
			for i, t := range matchedTypes {
				hits[i] = "type:" + t
			}
			source = "message_type"
		} else if len(hits) == 0 {
			hits = []string{""}
			source = "sender"
		}
		ids := []int64{}
		for _, k := range hits {
			var uidPtr, namePtr *string
			if p.SenderUID != "" {
				v := p.SenderUID
				uidPtr = &v
			}
			if p.SenderName != "" {
				v := p.SenderName
				namePtr = &v
			}
			rec := models.RuleHit{
				RuleID:         r.ID,
				AccountID:      e.Account,
				GroupID:        e.Group,
				MessageID:      e.Message,
				MatchedKeyword: k,
				MessageTime:    p.MessageTime,
				SenderUID:      uidPtr,
				SenderName:     namePtr,
				CreatedAt:      time.Now().Unix(),
			}
			res := tx.WithContext(ctx).Clauses(clause.OnConflict{
				Columns:   []clause.Column{{Name: "rule_id"}, {Name: "account_id"}, {Name: "group_id"}, {Name: "message_id"}, {Name: "matched_keyword"}},
				DoNothing: true,
			}, clause.Returning{Columns: []clause.Column{{Name: "id"}}}).Create(&rec)
			if res.Error != nil {
				return stats, res.Error
			}
			hitID := rec.ID
			if res.RowsAffected == 0 || hitID == 0 {
				var existing models.RuleHit
				if err := tx.WithContext(ctx).Model(&models.RuleHit{}).
					Select("id").
					Where("rule_id = ? AND account_id = ? AND group_id = ? AND message_id = ? AND matched_keyword = ?",
						r.ID, e.Account, e.Group, e.Message, k).
					Take(&existing).Error; err != nil {
					return stats, err
				}
				hitID = existing.ID
			}
			ids = append(ids, hitID)
		}
		group := p.GroupName
		if group == "" {
			group = e.Source
		}
		stamp := time.Now().Unix()
		if p.MessageTime != nil {
			stamp = *p.MessageTime
		}
		alert, err := json.Marshal(map[string]any{"accountId": e.Account, "groupId": e.Group, "messageId": e.Message, "ruleId": r.ID, "routeSource": source,
			"matchedKeywords": keywords, "messageTypes": matchedTypes, "content": p.Content, "senderName": p.SenderName, "groupName": trim(group), "messageTime": stamp})
		if err != nil {
			return stats, err
		}
		deliveredCount, err := w.deliver(ctx, tx, e, r, ids, string(alert), p.MessageTypes)
		if err != nil {
			return stats, err
		}
		stats.pushJobs += deliveredCount
	}
	if stats.pushJobs > 0 {
		pgnotify.Notify(ctx, tx, pgnotify.ChannelPushJobs)
	}
	return stats, nil
}

type pushJobInsert struct {
	OwnerUserID     string        `gorm:"column:owner_user_id"`
	AlertEventID    int           `gorm:"column:alert_event_id"`
	Platform        string        `gorm:"column:platform"`
	ChannelConfigID int           `gorm:"column:channel_config_id"`
	RuleID          int           `gorm:"column:rule_id"`
	DestinationID   int           `gorm:"column:destination_id"`
	TargetChat      string        `gorm:"column:target_chat"`
	RuleHitIDs      pq.Int64Array `gorm:"column:rule_hit_ids;type:bigint[]"`
	AlertJSON       string        `gorm:"column:alert_json"`
	Template        *string       `gorm:"column:template"`
	Priority        int16         `gorm:"column:priority"`
	CreatedAt       int64         `gorm:"column:created_at"`
	UpdatedAt       int64         `gorm:"column:updated_at"`
}

func (pushJobInsert) TableName() string { return models.PushJob{}.TableName() }

type destination struct {
	id, channel              int
	platform, chat, template string
	policy                   strategy
}

func (w *worker) deliver(ctx context.Context, tx *gorm.DB, e event, r rule, hits []int64, alert string, msgTypes []string) (int, error) {
	// Serialize decisions for each destination before reading its throttle state.
	var rows []struct {
		ID           int    `gorm:"column:id"`
		ChannelID    int    `gorm:"column:channel_config_id"`
		Platform     string `gorm:"column:platform"`
		ChatID       string `gorm:"column:chat_id"`
		Template     string `gorm:"column:template"`
		PushStrategy []byte `gorm:"column:push_strategy"`
	}
	if err := tx.WithContext(ctx).Table("monitor_rule_destinations AS d").
		Select("d.id, t.channel_config_id, d.platform, t.chat_id, d.template, d.push_strategy").
		Joins("JOIN push_targets AS t ON t.id = d.target_id").
		Clauses(clause.Locking{Strength: "UPDATE", Table: clause.Table{Name: "d"}}).
		Where("d.rule_id = ? AND d.enabled = 1 AND t.enabled = 1", r.ID).
		Order("d.id ASC").
		Scan(&rows).Error; err != nil {
		return 0, err
	}
	dests := make([]destination, 0, len(rows))
	for _, row := range rows {
		d := destination{
			id:       row.ID,
			channel:  row.ChannelID,
			platform: row.Platform,
			chat:     row.ChatID,
			template: row.Template,
		}
		policy, err := decodeStrategy(row.PushStrategy)
		if err != nil {
			return 0, err
		}
		d.policy = policy
		dests = append(dests, d)
	}
	jobPriority := pushJobPriority(msgTypes, r)
	deliveredCount := 0
	for _, d := range dests {
		now := time.Now().In(w.zone)
		throttle, maximum := d.policy.limits()
		var last, count int64
		if throttle > 0 {
			if err := tx.WithContext(ctx).Model(&models.PushJob{}).
				Select("coalesce(sent_at, created_at)").
				Where("destination_id = ? AND status IN ('queued', 'sending', 'delivering', 'sent')", d.id).
				Order("coalesce(sent_at, created_at) DESC").
				Limit(1).
				Scan(&last).Error; err != nil {
				return deliveredCount, err
			}
		}
		if maximum > 0 {
			if err := tx.WithContext(ctx).Model(&models.PushJob{}).
				Where("destination_id = ? AND created_at >= ? AND status <> ?", d.id, now.Unix()-3600, "cancelled").
				Count(&count).Error; err != nil {
				return deliveredCount, err
			}
		}
		if !d.policy.allows(now, last, count) {
			continue
		}
		var tplPtr *string
		if d.template != "" {
			t := d.template
			tplPtr = &t
		}
		ts := now.Unix()
		row := pushJobInsert{
			OwnerUserID:     e.Owner,
			AlertEventID:    e.ID,
			Platform:        d.platform,
			ChannelConfigID: d.channel,
			RuleID:          r.ID,
			DestinationID:   d.id,
			TargetChat:      d.chat,
			RuleHitIDs:      pq.Int64Array(hits),
			AlertJSON:       alert,
			Template:        tplPtr,
			Priority:        jobPriority,
			CreatedAt:       ts,
			UpdatedAt:       ts,
		}
		res := tx.WithContext(ctx).Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "alert_event_id"}, {Name: "destination_id"}},
			DoNothing: true,
		}).Create(&row)
		if res.Error != nil {
			return deliveredCount, res.Error
		}
		if res.RowsAffected > 0 {
			deliveredCount++
		}
	}
	return deliveredCount, nil
}
