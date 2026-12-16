package collector

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"slices"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"weibogroup/internal/models"
)

const (
	quoteClaimLeaseSec         = 30
	quoteBaseBackoffSec        = 60
	quoteMaxBackoffExp         = 6
	quoteTextIndexPrefixLen    = 256
	quoteTruncatedPrefixKeyLen = 6
	quoteReverseLookupLimit    = 200
	quoteRecentWindowLimit     = 200
	maxQuoteTreeDepth          = 10
)

type quoteBoundary struct {
	MessageID   string
	MessageTime sql.NullInt64
}

func (b *quoteBoundary) strictlyPrecedes(messageID string, messageTime *int64) bool {
	if b == nil {
		return true
	}
	var ts sql.NullInt64
	if messageTime != nil {
		ts = sql.NullInt64{Int64: *messageTime, Valid: true}
	}
	return boundaryStrictlyPrecedes(*b, quoteBoundary{MessageID: messageID, MessageTime: ts})
}

func boundaryStrictlyPrecedes(a, b quoteBoundary) bool {
	if a.MessageID == b.MessageID {
		return false
	}
	if !b.MessageTime.Valid {
		return false
	}
	if !a.MessageTime.Valid {
		return compareMessageID(a.MessageID, b.MessageID) < 0
	}
	if a.MessageTime.Int64 != b.MessageTime.Int64 {
		return a.MessageTime.Int64 < b.MessageTime.Int64
	}
	return compareMessageID(a.MessageID, b.MessageID) < 0
}

func (s *Store) newestVisibleQuoteBoundary(ctx context.Context, accountID, groupID string, excludeMessageIDs []string) (*quoteBoundary, error) {
	var row struct {
		MessageID   string        `gorm:"column:message_id"`
		MessageTime sql.NullInt64 `gorm:"column:message_time"`
	}
	q := s.gdb(ctx).Model(&models.Message{}).
		Where("account_id = ? AND group_id = ? AND is_deleted = 0", accountID, groupID)
	if len(excludeMessageIDs) > 0 {
		q = q.Where("message_id NOT IN ?", excludeMessageIDs)
	}
	err := q.Select("message_id, message_time").
		Order("COALESCE(message_time, 0) DESC, " + models.MessageIDOrderFor("messages.message_id") + " DESC, message_id DESC").
		Limit(1).
		Take(&row).Error
	if models.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &quoteBoundary{MessageID: row.MessageID, MessageTime: row.MessageTime}, nil
}

type quoteSource struct {
	MessageID   string
	MessageTime sql.NullInt64
	SenderName  string
	SenderUID   string
	Content     string
	VisibleText string
	Quote       *ParsedQuote
}

func messageToQuoteSource(msg models.Message, fallbackScreenName string) quoteSource {
	var ts sql.NullInt64
	if msg.MessageTime != nil {
		ts = sql.NullInt64{Int64: *msg.MessageTime, Valid: true}
	}
	content := ""
	if msg.Content != nil {
		content = *msg.Content
	}
	senderName := ""
	if msg.SenderName != nil {
		senderName = *msg.SenderName
	}
	if senderName == "" {
		senderName = fallbackScreenName
	}
	senderUID := ""
	if msg.SenderUID != nil {
		senderUID = *msg.SenderUID
	}

	var q *ParsedQuote
	if len(msg.Quote) > 0 && string(msg.Quote) != "null" {
		var parsed ParsedQuote
		if json.Unmarshal(msg.Quote, &parsed) == nil {
			q = &parsed
		}
	}
	if q == nil && content != "" {
		q = ParseQuoteContent(content)
	}
	visible := ""
	if q != nil {
		visible = q.Text
	}
	return quoteSource{
		MessageID:   msg.MessageID,
		MessageTime: ts,
		SenderName:  senderName,
		SenderUID:   senderUID,
		Content:     content,
		VisibleText: visible,
		Quote:       q,
	}
}

func resolveUserScreenNames(ctx context.Context, tx *Store, accountID string, uids []string) (map[string]string, error) {
	if len(uids) == 0 {
		return nil, nil
	}
	var users []models.User
	if err := tx.gdb(ctx).
		Select("uid", "screen_name").
		Where(map[string]any{"account_id": accountID}).
		Where("uid IN ?", uids).
		Find(&users).Error; err != nil {
		return nil, err
	}
	out := make(map[string]string, len(users))
	for _, u := range users {
		if u.ScreenName != "" {
			out[u.UID] = u.ScreenName
		}
	}
	return out, nil
}

func runePrefix(s string, maxRunes int) string {
	if maxRunes <= 0 || s == "" {
		return ""
	}
	count := 0
	for i := range s {
		if count == maxRunes {
			return s[:i]
		}
		count++
	}
	return s
}

func escapeLikePattern(s string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(s)
}

func compareMessageID(a, b string) int {
	return strings.Compare(models.MessageIDOrderKey(a), models.MessageIDOrderKey(b))
}

func quoteSourceTexts(content string, q *ParsedQuote) []string {
	seen := make(map[string]struct{}, 2)
	out := make([]string, 0, 2)
	qText := ""
	if q != nil {
		qText = q.Text
	}
	for _, s := range []string{content, qText} {
		if s == "" {
			continue
		}
		if _, ok := seen[s]; !ok {
			seen[s] = struct{}{}
			out = append(out, s)
		}
	}
	return out
}

func quoteTextMatches(quotedContent string, candidates []string) bool {
	if strings.HasSuffix(quotedContent, "…") {
		prefix := strings.TrimSuffix(quotedContent, "…")
		if prefix == "" {
			return false
		}
		for _, c := range candidates {
			if strings.HasPrefix(c, prefix) {
				return true
			}
		}
		return false
	}
	return slices.Contains(candidates, quotedContent)
}

func quoteSourceMatchesContent(src quoteSource, quotedContent string) bool {
	candidates := make([]string, 0, 2)
	if src.Content != "" {
		candidates = append(candidates, src.Content)
	}
	if src.VisibleText != "" {
		candidates = append(candidates, src.VisibleText)
	}
	return quoteTextMatches(quotedContent, candidates)
}

func quoteSourcePrecedes(src quoteSource, boundary quoteBoundary) bool {
	if src.MessageID == boundary.MessageID {
		return false
	}
	if !boundary.MessageTime.Valid {
		return compareMessageID(src.MessageID, boundary.MessageID) < 0
	}
	srcTime := int64(0)
	if src.MessageTime.Valid {
		srcTime = src.MessageTime.Int64
	}
	return srcTime < boundary.MessageTime.Int64 ||
		(srcTime == boundary.MessageTime.Int64 && compareMessageID(src.MessageID, boundary.MessageID) < 0)
}

func sourceMatchesNode(src quoteSource, node ParsedQuote) bool {
	if node.QuotedContent == "" {
		return true
	}
	return quoteSourceMatchesContent(src, node.QuotedContent)
}

func quoteNeedsResolution(q *ParsedQuote) bool {
	if q == nil {
		return false
	}
	if q.QuotedContent != "" && mediaPlaceholders[strings.TrimSpace(q.QuotedContent)] {
		return (q.MessageID != nil && *q.MessageID != "") || quoteNeedsResolution(q.Nested)
	}
	if q.QuotedContent != "" && (q.MessageID == nil || *q.MessageID == "" || q.Sender == nil || *q.Sender == "") {
		return true
	}
	return quoteNeedsResolution(q.Nested)
}

func quoteTreeMatchesTexts(q *ParsedQuote, texts map[string]struct{}) bool {
	if q == nil {
		return false
	}
	if q.QuotedContent != "" && !mediaPlaceholders[strings.TrimSpace(q.QuotedContent)] {
		for candidate := range texts {
			if quoteTextMatches(q.QuotedContent, []string{candidate}) {
				return true
			}
		}
	}
	return quoteTreeMatchesTexts(q.Nested, texts)
}

func mergeSourceQuote(current, inherited *ParsedQuote, depth int) *ParsedQuote {
	if inherited == nil || depth > maxQuoteTreeDepth {
		return current
	}
	var nested *ParsedQuote
	if current != nil {
		nested = current.Nested
	}
	if depth < maxQuoteTreeDepth && inherited.Nested != nil {
		nested = mergeSourceQuote(nested, inherited.Nested, depth+1)
	}
	var sender *string
	if current != nil && current.Sender != nil && *current.Sender != "" {
		v := *current.Sender
		sender = &v
	} else if inherited.Sender != nil && *inherited.Sender != "" {
		v := *inherited.Sender
		sender = &v
	}
	text := inherited.Text
	if current != nil {
		text = current.Text
	}
	merged := &ParsedQuote{
		Sender: sender,
		Text:   text,
		Nested: nested,
	}
	if inherited.QuotedContent != "" {
		merged.QuotedContent = inherited.QuotedContent
	} else if current != nil && current.QuotedContent != "" {
		merged.QuotedContent = current.QuotedContent
	}
	if current != nil && current.MessageID != nil && *current.MessageID != "" {
		v := *current.MessageID
		merged.MessageID = &v
	} else if inherited.MessageID != nil && *inherited.MessageID != "" {
		v := *inherited.MessageID
		merged.MessageID = &v
	}
	if current != nil && current.SenderUID != nil && *current.SenderUID != "" {
		v := *current.SenderUID
		merged.SenderUID = &v
	} else if inherited.SenderUID != nil && *inherited.SenderUID != "" {
		v := *inherited.SenderUID
		merged.SenderUID = &v
	}
	return merged
}

func (s *Store) EnqueueQuoteRepairs(ctx context.Context, accountID, groupID string, messageIDs []string) error {
	if len(messageIDs) == 0 {
		return nil
	}
	seen := make(map[string]struct{}, len(messageIDs))
	uniq := make([]string, 0, len(messageIDs))
	for _, id := range messageIDs {
		if id == "" {
			continue
		}
		if _, ok := seen[id]; !ok {
			seen[id] = struct{}{}
			uniq = append(uniq, id)
		}
	}
	if len(uniq) == 0 {
		return nil
	}
	now := time.Now().Unix()
	rows := make([]models.QuoteRepairJob, 0, len(uniq))
	for _, id := range uniq {
		rows = append(rows, models.QuoteRepairJob{
			AccountID: accountID,
			GroupID:   groupID,
			MessageID: id,
			NextRunAt: now,
		})
	}
	return s.gdb(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "account_id"}, {Name: "group_id"}, {Name: "message_id"}},
		DoUpdates: clause.Assignments(map[string]any{"revision": gorm.Expr("quote_repair_jobs.revision + 1")}),
	}).Select("AccountID", "GroupID", "MessageID", "NextRunAt").Create(&rows).Error
}

// RunQuoteRepairBatch claims a small SKIP LOCKED batch of quote_repair_jobs and
// resolves forward/reverse quote message references within a strict statement timeout.
func (s *Store) RunQuoteRepairBatch(ctx context.Context, limit int, budgetMs int) (repaired, deferred int, err error) {
	if limit < 1 {
		limit = 20
	}
	if limit > 100 {
		limit = 100
	}
	if budgetMs < 1 {
		budgetMs = 1500
	}
	if budgetMs > 5000 {
		budgetMs = 5000
	}

	var jobs []models.QuoteRepairJob
	err = s.withTx(ctx, func(tx *Store) error {
		if err := tx.gdb(ctx).
			Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
			Where("next_run_at <= ?", models.NowEpochExpr()).
			Select("id", "account_id", "group_id", "message_id", "revision", "attempts").
			Order("next_run_at ASC, id ASC").
			Limit(limit).
			Find(&jobs).Error; err != nil {
			return err
		}
		if len(jobs) == 0 {
			return nil
		}
		ids := make([]int64, len(jobs))
		for i, j := range jobs {
			ids[i] = j.ID
		}
		return tx.gdb(ctx).Model(&models.QuoteRepairJob{}).
			Where("id IN ?", ids).
			Update("next_run_at", gorm.Expr("? + ?", models.NowEpochExpr(), quoteClaimLeaseSec)).Error
	})
	if err != nil {
		return 0, 0, err
	}
	if len(jobs) == 0 {
		return 0, 0, nil
	}

	type groupKey struct {
		accountID, groupID string
		soloID             int64
	}
	batches := make(map[groupKey][]models.QuoteRepairJob)
	var batchOrder []groupKey
	for _, j := range jobs {
		var solo int64
		if j.Attempts > 0 {
			solo = j.ID
		}
		k := groupKey{accountID: j.AccountID, groupID: j.GroupID, soloID: solo}
		if _, exists := batches[k]; !exists {
			batchOrder = append(batchOrder, k)
		}
		batches[k] = append(batches[k], j)
	}

	tickDeadline := time.Now().Add(5 * time.Second)
	processedKeys := make(map[groupKey]bool)
	for _, k := range batchOrder {
		if time.Now().After(tickDeadline) {
			break
		}
		processedKeys[k] = true
		batch := batches[k]
		if err := s.processQuoteBatchTx(ctx, k.accountID, k.groupID, batch, budgetMs); err != nil {
			deferred += len(batch)
			ids := make([]int64, len(batch))
			for i, b := range batch {
				ids[i] = b.ID
			}
			_ = s.gdb(ctx).Model(&models.QuoteRepairJob{}).
				Where("id IN ?", ids).
				Updates(map[string]any{
					"next_run_at": gorm.Expr("? + (? * (1 << LEAST(attempts, ?)))", models.NowEpochExpr(), quoteBaseBackoffSec, quoteMaxBackoffExp),
					"attempts":    gorm.Expr("attempts + 1"),
				}).Error
			continue
		}
		repaired += len(batch)
	}

	var unprocessedIDs []int64
	for k, batch := range batches {
		if !processedKeys[k] {
			for _, j := range batch {
				unprocessedIDs = append(unprocessedIDs, j.ID)
			}
		}
	}
	if len(unprocessedIDs) > 0 {
		_ = s.gdb(ctx).Model(&models.QuoteRepairJob{}).
			Where("id IN ?", unprocessedIDs).
			Update("next_run_at", models.NowEpochExpr()).Error
	}
	return repaired, deferred, nil
}

type quoteCandidate struct {
	MessageID   string
	MessageTime sql.NullInt64
	Quote       *ParsedQuote
	RawQuote    []byte
}

func (s *Store) setLocalStatementTimeout(ctx context.Context, budgetMs int) error {
	return s.gdb(ctx).Exec("SELECT set_config('statement_timeout', ?, true)", fmt.Sprintf("%dms", budgetMs)).Error
}

func (s *Store) processQuoteBatchTx(ctx context.Context, accountID, groupID string, batch []models.QuoteRepairJob, budgetMs int) error {
	return s.withTx(ctx, func(tx *Store) error {
		if err := tx.setLocalStatementTimeout(ctx, budgetMs); err != nil {
			return err
		}
		msgIDs := make([]string, len(batch))
		for i, j := range batch {
			msgIDs[i] = j.MessageID
		}
		var targets []models.Message
		if err := tx.gdb(ctx).
			Select("message_id", "content", "message_time", "sender_name", "sender_uid", "recall_placeholder", "quote").
			Where(map[string]any{"account_id": accountID, "group_id": groupID, "is_deleted": 0}).
			Where("message_id IN ?", msgIDs).
			Find(&targets).Error; err != nil {
			return err
		}

		candidates := make(map[string]quoteCandidate, len(targets))
		reverseTextSet := make(map[string]struct{}, len(targets)*2)
		var reverseTexts []string
		var earliestBoundary quoteBoundary
		hasEarliest := false
		allHaveTime := true
		for _, r := range targets {
			src := messageToQuoteSource(r, "")
			if src.Quote != nil && quoteNeedsResolution(src.Quote) {
				candidates[r.MessageID] = quoteCandidate{
					MessageID:   r.MessageID,
					MessageTime: src.MessageTime,
					Quote:       src.Quote,
					RawQuote:    r.Quote,
				}
			}
			if r.RecallPlaceholder != 0 {
				continue
			}
			texts := quoteSourceTexts(src.Content, src.Quote)
			if len(texts) == 0 {
				continue
			}
			for _, t := range texts {
				if _, ok := reverseTextSet[t]; !ok {
					reverseTextSet[t] = struct{}{}
					reverseTexts = append(reverseTexts, t)
				}
			}
			b := quoteBoundary{MessageID: r.MessageID, MessageTime: src.MessageTime}
			if !src.MessageTime.Valid {
				allHaveTime = false
			}
			if !hasEarliest || boundaryStrictlyPrecedes(b, earliestBoundary) {
				earliestBoundary = b
				hasEarliest = true
			}
		}

		if len(reverseTexts) > 0 {
			needReverse := true
			if allHaveTime && hasEarliest {
				newestOther, err := tx.newestVisibleQuoteBoundary(ctx, accountID, groupID, msgIDs)
				if err != nil {
					return err
				}
				if newestOther == nil || boundaryStrictlyPrecedes(*newestOther, earliestBoundary) {
					needReverse = false
				}
			}
			if needReverse {
				reverseRows, err := findReverseQuoteCandidates(ctx, tx, accountID, groupID, msgIDs, reverseTexts, reverseTextSet, earliestBoundary.MessageTime.Int64, allHaveTime)
				if err != nil {
					return err
				}
				for _, cand := range reverseRows {
					if _, exists := candidates[cand.MessageID]; !exists {
						candidates[cand.MessageID] = cand
					}
				}
			}
		}

		ordered := make([]quoteCandidate, 0, len(candidates))
		for _, cand := range candidates {
			ordered = append(ordered, cand)
		}
		slices.SortFunc(ordered, func(a, b quoteCandidate) int {
			ta, tb := int64(0), int64(0)
			if a.MessageTime.Valid {
				ta = a.MessageTime.Int64
			}
			if b.MessageTime.Valid {
				tb = b.MessageTime.Int64
			}
			if ta != tb {
				if ta < tb {
					return -1
				}
				return 1
			}
			return compareMessageID(a.MessageID, b.MessageID)
		})

		var cache *quoteBatchCache
		if len(ordered) > 0 {
			cache = newQuoteBatchCache()
			if err := cache.seedTargets(ctx, tx, accountID, targets); err != nil {
				return err
			}
			var maxCandTime int64
			hasMaxTime := false
			for _, cand := range ordered {
				if cand.MessageTime.Valid && (!hasMaxTime || cand.MessageTime.Int64 > maxCandTime) {
					maxCandTime = cand.MessageTime.Int64
					hasMaxTime = true
				}
			}
			if hasMaxTime {
				if err := cache.preloadRecentWindow(ctx, tx, accountID, groupID, maxCandTime); err != nil {
					return err
				}
			}
		}

		linked := 0
		for _, cand := range ordered {
			beforeJSON, _ := json.Marshal(cand.Quote)
			resolved, changed, err := resolveQuoteTree(ctx, tx, accountID, groupID, *cand.Quote, quoteBoundary{
				MessageID:   cand.MessageID,
				MessageTime: cand.MessageTime,
			}, cache)
			if err != nil {
				return err
			}
			if !changed {
				if cache != nil && !quoteNeedsResolution(cand.Quote) {
					cache.setResolvedTree(cand.MessageID, cand.Quote)
				}
				continue
			}
			afterJSON, _ := json.Marshal(&resolved)
			if string(beforeJSON) == string(afterJSON) {
				if cache != nil && !quoteNeedsResolution(&resolved) {
					cache.setResolvedTree(cand.MessageID, &resolved)
				}
				continue
			}
			updateQ := tx.gdb(ctx).Model(&models.Message{}).
				Where(map[string]any{"account_id": accountID, "group_id": groupID, "message_id": cand.MessageID})
			if len(cand.RawQuote) == 0 || string(cand.RawQuote) == "null" {
				updateQ = updateQ.Where(clause.Or(
					clause.Eq{Column: clause.Column{Name: "quote"}, Value: nil},
					clause.Expr{SQL: "quote = 'null'::jsonb"},
				))
			} else {
				updateQ = updateQ.Where(clause.Expr{SQL: "quote = ?::jsonb", Vars: []any{string(cand.RawQuote)}})
			}
			res := updateQ.Updates(map[string]any{
				"quote":      string(afterJSON),
				"updated_at": models.NowEpochExpr(),
			})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected > 0 {
				linked++
				if cache != nil {
					cp := resolved
					cache.setResolvedTree(cand.MessageID, &cp)
				}
			}
		}

		if linked > 0 {
			_ = tx.gdb(ctx).Model(&models.Group{}).
				Where(map[string]any{"account_id": accountID, "group_id": groupID}).
				Update("quote_revision", gorm.Expr("quote_revision + 1")).Error
		}

		if len(batch) > 0 {
			tuples := make([][]any, len(batch))
			for i, j := range batch {
				tuples[i] = []any{j.ID, j.Revision}
			}
			var deleted []models.QuoteRepairJob
			if err := tx.gdb(ctx).
				Clauses(clause.Returning{Columns: []clause.Column{{Name: "id"}}}).
				Where("(id, revision) IN ?", tuples).
				Delete(&deleted).Error; err != nil {
				return err
			}
			if len(deleted) < len(batch) {
				deletedIDs := make(map[int64]struct{}, len(deleted))
				for _, d := range deleted {
					deletedIDs[d.ID] = struct{}{}
				}
				var bumpedIDs []int64
				for _, j := range batch {
					if _, ok := deletedIDs[j.ID]; !ok {
						bumpedIDs = append(bumpedIDs, j.ID)
					}
				}
				if len(bumpedIDs) > 0 {
					_ = tx.gdb(ctx).Model(&models.QuoteRepairJob{}).
						Where("id IN ?", bumpedIDs).
						Update("next_run_at", models.NowEpochExpr()).Error
				}
			}
		}
		return nil
	})
}

type quoteBatchCache struct {
	byID           map[string]*quoteSource
	usersByUID     map[string]string
	resolvedTree   map[string]*ParsedQuote
	windowSources  []quoteSource
	windowByText   map[string][]quoteSource
	windowMaxTime  int64
	windowLoaded   bool
	windowComplete bool
}

func newQuoteBatchCache() *quoteBatchCache {
	return &quoteBatchCache{
		byID:         make(map[string]*quoteSource),
		usersByUID:   make(map[string]string),
		resolvedTree: make(map[string]*ParsedQuote),
		windowByText: make(map[string][]quoteSource),
	}
}

func (c *quoteBatchCache) setResolvedTree(messageID string, q *ParsedQuote) {
	if c == nil || q == nil {
		return
	}
	c.resolvedTree[messageID] = q
	if src, ok := c.byID[messageID]; ok && src != nil {
		cp := *src
		cp.Quote = q
		cp.VisibleText = q.Text
		c.byID[messageID] = &cp
	}
}

func (c *quoteBatchCache) attachResolved(src quoteSource) quoteSource {
	if c != nil {
		if q, ok := c.resolvedTree[src.MessageID]; ok && q != nil {
			src.Quote = q
			src.VisibleText = q.Text
		}
	}
	return src
}

func (c *quoteBatchCache) resolveScreenNames(ctx context.Context, tx *Store, accountID string, uids []string) (map[string]string, error) {
	if len(uids) == 0 {
		return nil, nil
	}
	if c == nil {
		return resolveUserScreenNames(ctx, tx, accountID, uids)
	}
	var missing []string
	missingSet := make(map[string]struct{})
	for _, uid := range uids {
		if uid == "" {
			continue
		}
		if _, cached := c.usersByUID[uid]; cached {
			continue
		}
		if _, dup := missingSet[uid]; !dup {
			missingSet[uid] = struct{}{}
			missing = append(missing, uid)
		}
	}
	if len(missing) > 0 {
		fetched, err := resolveUserScreenNames(ctx, tx, accountID, missing)
		if err != nil {
			return nil, err
		}
		for _, uid := range missing {
			c.usersByUID[uid] = fetched[uid]
		}
	}
	out := make(map[string]string, len(uids))
	for _, uid := range uids {
		if name := c.usersByUID[uid]; name != "" {
			out[uid] = name
		}
	}
	return out, nil
}

func (c *quoteBatchCache) seedTargets(ctx context.Context, tx *Store, accountID string, targets []models.Message) error {
	if c == nil || len(targets) == 0 {
		return nil
	}
	var missingUIDs []string
	for _, m := range targets {
		if m.RecallPlaceholder == 0 && (m.SenderName == nil || *m.SenderName == "") && m.SenderUID != nil && *m.SenderUID != "" {
			missingUIDs = append(missingUIDs, *m.SenderUID)
		}
	}
	names, err := c.resolveScreenNames(ctx, tx, accountID, missingUIDs)
	if err != nil {
		return err
	}
	for _, m := range targets {
		if m.RecallPlaceholder != 0 {
			c.byID[m.MessageID] = nil
			continue
		}
		fallback := ""
		if m.SenderUID != nil {
			fallback = names[*m.SenderUID]
		}
		src := messageToQuoteSource(m, fallback)
		c.byID[m.MessageID] = &src
	}
	return nil
}

func (c *quoteBatchCache) preloadRecentWindow(ctx context.Context, tx *Store, accountID, groupID string, maxTime int64) error {
	if c == nil {
		return nil
	}
	var rows []models.Message
	if err := tx.gdb(ctx).
		Select("message_id", "message_time", "sender_name", "sender_uid", "content", "quote").
		Where(map[string]any{
			"account_id":         accountID,
			"group_id":           groupID,
			"is_deleted":         0,
			"recall_placeholder": 0,
		}).
		Where("COALESCE(message_time, 0) <= ?", maxTime).
		Order("COALESCE(message_time, 0) DESC, " + models.MessageIDOrderFor("messages.message_id") + " DESC, message_id DESC").
		Limit(quoteRecentWindowLimit).
		Find(&rows).Error; err != nil {
		return err
	}
	var missingUIDs []string
	for _, r := range rows {
		if (r.SenderName == nil || *r.SenderName == "") && r.SenderUID != nil && *r.SenderUID != "" {
			missingUIDs = append(missingUIDs, *r.SenderUID)
		}
	}
	names, err := c.resolveScreenNames(ctx, tx, accountID, missingUIDs)
	if err != nil {
		return err
	}
	c.windowSources = make([]quoteSource, 0, len(rows))
	c.windowByText = make(map[string][]quoteSource, len(rows))
	for _, r := range rows {
		fallback := ""
		if r.SenderUID != nil {
			fallback = names[*r.SenderUID]
		}
		src := messageToQuoteSource(r, fallback)
		c.windowSources = append(c.windowSources, src)
		if _, exists := c.byID[src.MessageID]; !exists {
			cp := src
			c.byID[src.MessageID] = &cp
		}
		if src.Content != "" {
			c.windowByText[src.Content] = append(c.windowByText[src.Content], src)
		}
		if src.VisibleText != "" && src.VisibleText != src.Content {
			c.windowByText[src.VisibleText] = append(c.windowByText[src.VisibleText], src)
		}
	}
	c.windowMaxTime = maxTime
	c.windowLoaded = true
	c.windowComplete = len(rows) < quoteRecentWindowLimit
	return nil
}

func (c *quoteBatchCache) lookupWindow(quotedContent, quotedSender string, boundary quoteBoundary) (*quoteSource, bool) {
	if c == nil || !c.windowLoaded || !boundary.MessageTime.Valid || boundary.MessageTime.Int64 > c.windowMaxTime {
		return nil, false
	}
	isPrefix := strings.HasSuffix(quotedContent, "…")
	var pool []quoteSource
	if isPrefix {
		pool = c.windowSources
	} else {
		pool = c.windowByText[quotedContent]
	}

	var matching []quoteSource
	for _, src := range pool {
		if !quoteSourcePrecedes(src, boundary) {
			continue
		}
		if isPrefix && !quoteSourceMatchesContent(src, quotedContent) {
			continue
		}
		src = c.attachResolved(src)
		if quotedSender != "" && src.SenderName == quotedSender {
			return &src, true
		}
		matching = append(matching, src)
		if quotedSender == "" && len(matching) >= 2 {
			return nil, true
		}
	}
	if c.windowComplete {
		if len(matching) == 1 {
			return &matching[0], true
		}
		return nil, true
	}
	return nil, false
}

func truncatedReversePrefixKeys(texts []string) []string {
	seen := make(map[string]struct{}, len(texts)*quoteTruncatedPrefixKeyLen)
	out := make([]string, 0, len(texts)*quoteTruncatedPrefixKeyLen)
	for _, t := range texts {
		count := 0
		for i := range t {
			if count > 0 {
				p := t[:i]
				if _, ok := seen[p]; !ok {
					seen[p] = struct{}{}
					out = append(out, p)
				}
			}
			count++
			if count > quoteTruncatedPrefixKeyLen {
				break
			}
		}
		if count > 0 && count <= quoteTruncatedPrefixKeyLen {
			if _, ok := seen[t]; !ok {
				seen[t] = struct{}{}
				out = append(out, t)
			}
		}
	}
	return out
}

func findReverseQuoteCandidates(
	ctx context.Context,
	tx *Store,
	accountID, groupID string,
	targetIDs []string,
	reverseTexts []string,
	reverseTextSet map[string]struct{},
	earliestTime int64,
	allHaveTime bool,
) ([]quoteCandidate, error) {
	seenPrefixes := make(map[string]struct{}, len(reverseTexts))
	exactKeys := make([]string, 0, len(reverseTexts))
	for _, t := range reverseTexts {
		p := runePrefix(t, quoteTextIndexPrefixLen)
		if p == "" {
			continue
		}
		if _, ok := seenPrefixes[p]; !ok {
			seenPrefixes[p] = struct{}{}
			exactKeys = append(exactKeys, p)
		}
	}
	truncKeys := truncatedReversePrefixKeys(reverseTexts)

	byID := make(map[string]quoteCandidate)
	runLookup := func(isTruncated bool, keys []string) error {
		if len(keys) == 0 {
			return nil
		}
		q := tx.gdb(ctx).Table("unlinked_quote_refs AS r").
			Select("m.message_id, m.message_time, m.quote").
			Joins("JOIN messages AS m ON m.account_id = r.account_id AND m.group_id = r.group_id AND m.message_id = r.message_id").
			Where("r.account_id = ? AND r.group_id = ?", accountID, groupID).
			Where("m.is_deleted = 0")
		if isTruncated {
			q = q.Where("r.is_truncated")
		} else {
			q = q.Where("NOT r.is_truncated")
		}
		q = q.Where("r.quoted_prefix IN ?", keys)
		if len(targetIDs) > 0 {
			q = q.Where("r.message_id NOT IN ?", targetIDs)
		}
		if allHaveTime {
			q = q.Where("r.message_time IS NULL OR r.message_time >= ?", earliestTime)
		}
		var rows []models.Message
		if err := q.Order("r.message_time ASC NULLS LAST, r.message_id ASC").
			Limit(quoteReverseLookupLimit).
			Find(&rows).Error; err != nil {
			return err
		}
		for _, r := range rows {
			if _, exists := byID[r.MessageID]; exists {
				continue
			}
			src := messageToQuoteSource(r, "")
			if src.Quote == nil || !quoteNeedsResolution(src.Quote) || !quoteTreeMatchesTexts(src.Quote, reverseTextSet) {
				continue
			}
			byID[r.MessageID] = quoteCandidate{
				MessageID:   r.MessageID,
				MessageTime: src.MessageTime,
				Quote:       src.Quote,
				RawQuote:    r.Quote,
			}
		}
		return nil
	}

	if err := runLookup(false, exactKeys); err != nil {
		return nil, err
	}
	if err := runLookup(true, truncKeys); err != nil {
		return nil, err
	}

	out := make([]quoteCandidate, 0, len(byID))
	for _, cand := range byID {
		out = append(out, cand)
	}
	return out, nil
}

func loadQuoteSourceByID(ctx context.Context, tx *Store, accountID, groupID, messageID string, cache *quoteBatchCache) (*quoteSource, error) {
	if cache != nil {
		if cached, ok := cache.byID[messageID]; ok {
			if cached == nil {
				return nil, nil
			}
			cp := cache.attachResolved(*cached)
			return &cp, nil
		}
	}
	var msg models.Message
	err := tx.gdb(ctx).
		Select("message_id", "message_time", "sender_name", "sender_uid", "content", "quote").
		Where(map[string]any{
			"account_id":         accountID,
			"group_id":           groupID,
			"message_id":         messageID,
			"is_deleted":         0,
			"recall_placeholder": 0,
		}).
		Take(&msg).Error
	if errors.Is(err, gorm.ErrRecordNotFound) {
		if cache != nil {
			cache.byID[messageID] = nil
		}
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	fallbackName := ""
	if (msg.SenderName == nil || *msg.SenderName == "") && msg.SenderUID != nil && *msg.SenderUID != "" {
		names, err := cache.resolveScreenNames(ctx, tx, accountID, []string{*msg.SenderUID})
		if err != nil {
			return nil, err
		}
		fallbackName = names[*msg.SenderUID]
	}
	src := messageToQuoteSource(msg, fallbackName)
	if cache != nil {
		cp := cache.attachResolved(src)
		cache.byID[messageID] = &cp
		out := cp
		return &out, nil
	}
	return &src, nil
}

func applyQuoteSourceTextFilter(q *gorm.DB, expr string, exprArgs []any, quotedContent string, isPrefix bool, prefix string) *gorm.DB {
	leftExpr := fmt.Sprintf("left((%s), %d)", expr, quoteTextIndexPrefixLen)
	args := make([]any, 0, len(exprArgs)*2+2)
	args = append(args, exprArgs...)
	if isPrefix {
		idxPat := escapeLikePattern(runePrefix(prefix, quoteTextIndexPrefixLen)) + "%"
		fullPat := escapeLikePattern(prefix) + "%"
		args = append(args, idxPat)
		args = append(args, exprArgs...)
		args = append(args, fullPat)
		return q.Where(leftExpr+` LIKE ? ESCAPE '\' AND `+expr+` LIKE ? ESCAPE '\'`, args...)
	}
	idxVal := runePrefix(quotedContent, quoteTextIndexPrefixLen)
	args = append(args, idxVal)
	args = append(args, exprArgs...)
	args = append(args, quotedContent)
	return q.Where(leftExpr+" = ? AND "+expr+" = ?", args...)
}

func pickQuoteSourceCandidate(
	ctx context.Context,
	tx *Store,
	accountID, quotedContent, quotedSender string,
	boundary quoteBoundary,
	byID map[string]models.Message,
	cache *quoteBatchCache,
) (winner *quoteSource, matchCount int, err error) {
	if len(byID) == 0 {
		return nil, 0, nil
	}
	missingUIDSet := make(map[string]struct{})
	var missingUIDs []string
	for _, r := range byID {
		if (r.SenderName == nil || *r.SenderName == "") && r.SenderUID != nil && *r.SenderUID != "" {
			if _, ok := missingUIDSet[*r.SenderUID]; !ok {
				missingUIDSet[*r.SenderUID] = struct{}{}
				missingUIDs = append(missingUIDs, *r.SenderUID)
			}
		}
	}
	screenNames, err := cache.resolveScreenNames(ctx, tx, accountID, missingUIDs)
	if err != nil {
		return nil, 0, err
	}

	var matching []quoteSource
	for _, r := range byID {
		fallbackName := ""
		if r.SenderUID != nil {
			fallbackName = screenNames[*r.SenderUID]
		}
		src := messageToQuoteSource(r, fallbackName)
		if cache != nil {
			src = cache.attachResolved(src)
			if _, exists := cache.byID[src.MessageID]; !exists {
				cp := src
				cache.byID[src.MessageID] = &cp
			}
		}
		if quoteSourcePrecedes(src, boundary) && quoteSourceMatchesContent(src, quotedContent) {
			matching = append(matching, src)
		}
	}
	if len(matching) == 0 {
		return nil, 0, nil
	}
	slices.SortFunc(matching, func(a, b quoteSource) int {
		ta, tb := int64(0), int64(0)
		if a.MessageTime.Valid {
			ta = a.MessageTime.Int64
		}
		if b.MessageTime.Valid {
			tb = b.MessageTime.Int64
		}
		if ta != tb {
			if ta > tb {
				return -1
			}
			return 1
		}
		return compareMessageID(b.MessageID, a.MessageID)
	})
	if len(matching) > 20 {
		matching = matching[:20]
	}
	if quotedSender != "" {
		for i := range matching {
			if matching[i].SenderName == quotedSender {
				return &matching[i], len(matching), nil
			}
		}
	}
	if len(matching) == 1 {
		return &matching[0], 1, nil
	}
	return nil, len(matching), nil
}

func findQuoteSourceByContent(
	ctx context.Context,
	tx *Store,
	accountID, groupID, quotedContent, quotedSender string,
	boundary quoteBoundary,
	cache *quoteBatchCache,
) (*quoteSource, error) {
	if quotedContent == "" || mediaPlaceholders[strings.TrimSpace(quotedContent)] {
		return nil, nil
	}
	isPrefix := strings.HasSuffix(quotedContent, "…")
	prefix := ""
	if isPrefix {
		prefix = strings.TrimSuffix(quotedContent, "…")
		if prefix == "" {
			return nil, nil
		}
	}

	if cache != nil {
		if hit, decided := cache.lookupWindow(quotedContent, quotedSender, boundary); decided {
			return hit, nil
		}
	}

	type sourceExpr struct {
		guard    string
		expr     string
		exprArgs []any
	}
	runSourceQuery := func(se sourceExpr, minTime sql.NullInt64, into map[string]models.Message) error {
		q := tx.gdb(ctx).
			Select("message_id", "message_time", "sender_name", "sender_uid", "content", "quote").
			Where(map[string]any{
				"account_id":         accountID,
				"group_id":           groupID,
				"is_deleted":         0,
				"recall_placeholder": 0,
			}).
			Where("message_id <> ?", boundary.MessageID).
			Where(se.guard)
		if boundary.MessageTime.Valid {
			q = q.Where("message_time <= ? OR message_time IS NULL", boundary.MessageTime.Int64)
		}
		if minTime.Valid {
			q = q.Where("message_time >= ? OR message_time IS NULL", minTime.Int64)
		}
		q = applyQuoteSourceTextFilter(q, se.expr, se.exprArgs, quotedContent, isPrefix, prefix)

		var rows []models.Message
		if err := q.Order("message_time DESC NULLS LAST").
			Order("message_id DESC").
			Limit(20).
			Find(&rows).Error; err != nil {
			return err
		}
		for _, r := range rows {
			if _, exists := into[r.MessageID]; !exists {
				into[r.MessageID] = r
			}
		}
		return nil
	}

	contentExpr := sourceExpr{guard: "content IS NOT NULL", expr: "content"}
	quoteTextExpr := sourceExpr{guard: "quote IS NOT NULL AND (quote->>'text') IS NOT NULL", expr: "(quote->>'text')"}
	legacyTailExpr := sourceExpr{
		guard: "content LIKE '「%' AND (quote IS NULL OR quote = 'null'::jsonb)",
		expr:  "split_part(content, '」' || chr(10) || '- - - - - - - - - - - - - - -' || chr(10), -1)",
	}

	byID := make(map[string]models.Message)
	if err := runSourceQuery(contentExpr, sql.NullInt64{}, byID); err != nil {
		return nil, err
	}

	var minReplyTime sql.NullInt64
	if quotedSender != "" && len(byID) > 0 {
		w0, _, err := pickQuoteSourceCandidate(ctx, tx, accountID, quotedContent, quotedSender, boundary, byID, cache)
		if err != nil {
			return nil, err
		}
		if w0 != nil && w0.SenderName == quotedSender && w0.MessageTime.Valid {
			minReplyTime = w0.MessageTime
		}
	}

	if err := runSourceQuery(quoteTextExpr, minReplyTime, byID); err != nil {
		return nil, err
	}

	winner, matchCount, err := pickQuoteSourceCandidate(ctx, tx, accountID, quotedContent, quotedSender, boundary, byID, cache)
	if err != nil {
		return nil, err
	}
	if winner != nil && (quotedSender == "" || winner.SenderName == quotedSender) {
		return winner, nil
	}
	if quotedSender == "" && matchCount >= 2 {
		return nil, nil
	}

	// Legacy fallback for unparsed historical rows where quote IS NULL.
	if err := runSourceQuery(legacyTailExpr, sql.NullInt64{}, byID); err != nil {
		return nil, err
	}
	winner, _, err = pickQuoteSourceCandidate(ctx, tx, accountID, quotedContent, quotedSender, boundary, byID, cache)
	if err != nil {
		return nil, err
	}
	return winner, nil
}

func resolveQuoteTree(
	ctx context.Context,
	tx *Store,
	accountID, groupID string,
	root ParsedQuote,
	outerBoundary quoteBoundary,
	cache *quoteBatchCache,
) (ParsedQuote, bool, error) {
	var visit func(node ParsedQuote, before quoteBoundary, depth int, resolvingIDs map[string]bool) (ParsedQuote, bool, error)
	visit = func(node ParsedQuote, before quoteBoundary, depth int, resolvingIDs map[string]bool) (ParsedQuote, bool, error) {
		var src *quoteSource
		changed := false
		resolved := node
		if resolved.QuotedContent != "" && mediaPlaceholders[strings.TrimSpace(resolved.QuotedContent)] {
			if resolved.MessageID != nil {
				resolved.MessageID = nil
				changed = true
			}
		} else {
			if resolved.MessageID != nil && *resolved.MessageID != "" {
				var err error
				src, err = loadQuoteSourceByID(ctx, tx, accountID, groupID, *resolved.MessageID, cache)
				if err != nil {
					return node, false, err
				}
				if src == nil || !quoteSourcePrecedes(*src, before) || !sourceMatchesNode(*src, resolved) {
					src = nil
					resolved.MessageID = nil
					changed = true
				}
			}
			if src == nil && resolved.QuotedContent != "" && !mediaPlaceholders[strings.TrimSpace(resolved.QuotedContent)] {
				senderName := ""
				if resolved.Sender != nil {
					senderName = *resolved.Sender
				}
				var err error
				src, err = findQuoteSourceByContent(ctx, tx, accountID, groupID, resolved.QuotedContent, senderName, before, cache)
				if err != nil {
					return node, false, err
				}
			}
		}

		if src != nil {
			if resolved.MessageID == nil || *resolved.MessageID != src.MessageID {
				id := src.MessageID
				resolved.MessageID = &id
				changed = true
			}
			if (resolved.Sender == nil || *resolved.Sender == "") && src.SenderName != "" {
				s := src.SenderName
				resolved.Sender = &s
				changed = true
			}
			if (resolved.Sender == nil || *resolved.Sender == "") && src.SenderUID != "" &&
				(resolved.SenderUID == nil || *resolved.SenderUID != src.SenderUID) {
				uid := src.SenderUID
				resolved.SenderUID = &uid
				changed = true
			}
		}

		if resolved.Nested != nil && depth < maxQuoteTreeDepth && quoteNeedsResolution(resolved.Nested) {
			nestedBoundary := before
			if src != nil {
				nestedBoundary = quoteBoundary{MessageID: src.MessageID, MessageTime: src.MessageTime}
			}
			nestedResolved, nestedChanged, err := visit(*resolved.Nested, nestedBoundary, depth+1, resolvingIDs)
			if err != nil {
				return node, false, err
			}
			if nestedChanged {
				resolved.Nested = &nestedResolved
				changed = true
			}
		}

		if src != nil && src.Quote != nil && depth < maxQuoteTreeDepth {
			srcQuote := *src.Quote
			if cache != nil {
				if cached, ok := cache.resolvedTree[src.MessageID]; ok && cached != nil {
					srcQuote = *cached
				}
			}
			if !resolvingIDs[src.MessageID] {
				if quoteNeedsResolution(&srcQuote) {
					nextIDs := make(map[string]bool, len(resolvingIDs)+1)
					for k, v := range resolvingIDs {
						nextIDs[k] = v
					}
					nextIDs[src.MessageID] = true
					resolvedSrcQuote, _, err := visit(srcQuote, quoteBoundary{MessageID: src.MessageID, MessageTime: src.MessageTime}, depth+1, nextIDs)
					if err != nil {
						return node, false, err
					}
					srcQuote = resolvedSrcQuote
				}
			} else {
				srcQuote.Nested = nil
			}
			prevNestedJSON, _ := json.Marshal(resolved.Nested)
			merged := mergeSourceQuote(resolved.Nested, &srcQuote, depth+1)
			nextNestedJSON, _ := json.Marshal(merged)
			if string(prevNestedJSON) != string(nextNestedJSON) {
				resolved.Nested = merged
				changed = true
			}
		}

		return resolved, changed, nil
	}

	return visit(root, outerBoundary, 0, map[string]bool{})
}
