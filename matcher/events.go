package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"slices"
	"time"

	"github.com/lib/pq"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
	"weibogroup/internal/pgnotify"
)

type worker struct {
	db    *gorm.DB
	zone  *time.Location
	regex *regexEngine
}

type claim struct {
	ID int   `gorm:"column:id"`
	At int64 `gorm:"column:claimed_at"`
}

func (w *worker) claimEvents(ctx context.Context) ([]claim, error) {
	var claims []claim
	err := w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var rows []models.AlertEvent
		if err := tx.Model(&models.AlertEvent{}).
			Select("id").
			Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
			Where("status IN ? AND (status = ? OR claimed_at <= extract(epoch from now())::int - 300)", []string{"pending", "processing"}, "pending").
			Order("id ASC").
			Limit(100).
			Find(&rows).Error; err != nil {
			return err
		}
		if len(rows) == 0 {
			return nil
		}
		ids := make([]int, len(rows))
		for i, r := range rows {
			ids[i] = r.ID
		}
		var updated []models.AlertEvent
		if err := tx.Model(&updated).
			Clauses(clause.Returning{Columns: []clause.Column{{Name: "id"}, {Name: "claimed_at"}}}).
			Where("id IN ?", ids).
			Updates(map[string]any{
				"status":     "processing",
				"claimed_at": models.NowEpochExpr(),
			}).Error; err != nil {
			return err
		}
		claims = make([]claim, 0, len(updated))
		for _, u := range updated {
			var at int64
			if u.ClaimedAt != nil {
				at = *u.ClaimedAt
			}
			claims = append(claims, claim{ID: u.ID, At: at})
		}
		slices.SortFunc(claims, func(a, b claim) int { return a.ID - b.ID })
		return nil
	})
	return claims, err
}

func (w *worker) tick(ctx context.Context) error {
	ruleCache := make(map[string][]rule)
	const maxBatchesPerTick = 50
	for batch := 0; batch < maxBatchesPerTick; batch++ {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		claims, err := w.claimEvents(ctx)
		if err != nil {
			return err
		}
		if len(claims) == 0 {
			return nil
		}
		slog.Info("matcher claimed events", "count", len(claims))
		for _, c := range claims {
			if ctx.Err() != nil {
				return ctx.Err()
			}
			if err = w.process(ctx, c, ruleCache); err != nil && ctx.Err() == nil {
				// Retry with a fresh transaction and fresh rules after concurrent edits.
				if err = w.process(ctx, c, nil); err != nil {
					logFailure("process event", c.ID, err)
				}
			}
		}
		if len(claims) < 100 {
			return nil
		}
	}
	return nil
}

func (w *worker) process(ctx context.Context, c claim, ruleCache map[string][]rule) error {
	return w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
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
			OwnerUserID *string `gorm:"column:owner_user_id"`
		}
		res := tx.Table("alert_events AS a").
			Select("a.id, a.account_id, a.group_id, a.message_id, a.source, a.payload_json, u.owner_user_id").
			Joins("LEFT JOIN accounts AS u ON u.account_id = a.account_id").
			Clauses(clause.Locking{Strength: "UPDATE", Table: clause.Table{Name: "a"}}).
			Where("a.id = ? AND a.status = ? AND a.claimed_at = ?", c.ID, "processing", c.At).
			Limit(1).
			Scan(&row)
		if res.Error != nil || res.RowsAffected == 0 {
			return res.Error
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
				rules, err := loadRulesCached(ctx, tx, e.Owner, ruleCache)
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
			if err := w.matchEvent(ctx, tx, e, p, ruleCache); err != nil {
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
	return rules, nil
}

func loadRulesCached(ctx context.Context, tx *gorm.DB, owner string, ruleCache map[string][]rule) ([]rule, error) {
	if ruleCache != nil {
		if rules, ok := ruleCache[owner]; ok {
			return rules, nil
		}
	}
	rules, err := loadRules(ctx, tx, owner)
	if err != nil {
		return nil, err
	}
	if ruleCache != nil {
		ruleCache[owner] = rules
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

func (w *worker) matchEvent(ctx context.Context, tx *gorm.DB, e event, p payload, ruleCache map[string][]rule) error {
	rules, err := loadRulesCached(ctx, tx, e.Owner, ruleCache)
	if err != nil {
		return err
	}
	for _, r := range rules {
		keywords, matchedTypes, matched := r.matchWithTypes(e, p, w.regex)
		if !matched {
			continue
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
				return res.Error
			}
			hitID := rec.ID
			if res.RowsAffected == 0 || hitID == 0 {
				var existing models.RuleHit
				if err := tx.WithContext(ctx).Model(&models.RuleHit{}).
					Select("id").
					Where("rule_id = ? AND account_id = ? AND group_id = ? AND message_id = ? AND matched_keyword = ?",
						r.ID, e.Account, e.Group, e.Message, k).
					Take(&existing).Error; err != nil {
					return err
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
			return err
		}
		if err = w.deliver(ctx, tx, e, r.ID, ids, string(alert)); err != nil {
			return err
		}
	}
	return nil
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
	CreatedAt       int64         `gorm:"column:created_at"`
	UpdatedAt       int64         `gorm:"column:updated_at"`
}

func (pushJobInsert) TableName() string { return models.PushJob{}.TableName() }

type destination struct {
	id, channel              int
	platform, chat, template string
	policy                   strategy
}

func (w *worker) deliver(ctx context.Context, tx *gorm.DB, e event, ruleID int, hits []int64, alert string) error {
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
		Where("d.rule_id = ? AND d.enabled = 1 AND t.enabled = 1", ruleID).
		Order("d.id ASC").
		Scan(&rows).Error; err != nil {
		return err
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
			return err
		}
		d.policy = policy
		dests = append(dests, d)
	}
	deliveredAny := false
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
				return err
			}
		}
		if maximum > 0 {
			if err := tx.WithContext(ctx).Model(&models.PushJob{}).
				Where("destination_id = ? AND created_at >= ? AND status <> ?", d.id, now.Unix()-3600, "cancelled").
				Count(&count).Error; err != nil {
				return err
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
			RuleID:          ruleID,
			DestinationID:   d.id,
			TargetChat:      d.chat,
			RuleHitIDs:      pq.Int64Array(hits),
			AlertJSON:       alert,
			Template:        tplPtr,
			CreatedAt:       ts,
			UpdatedAt:       ts,
		}
		res := tx.WithContext(ctx).Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "alert_event_id"}, {Name: "destination_id"}},
			DoNothing: true,
		}).Create(&row)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected > 0 {
			deliveredAny = true
		}
	}
	if deliveredAny {
		pgnotify.Notify(ctx, tx, pgnotify.ChannelPushJobs)
	}
	return nil
}
