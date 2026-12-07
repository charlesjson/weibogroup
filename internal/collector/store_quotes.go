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
	quoteClaimLeaseSec      = 30
	quoteBaseBackoffSec     = 60
	quoteMaxBackoffExp      = 6
	quoteTextIndexPrefixLen = 256
	maxQuoteTreeDepth       = 10
)

type quoteBoundary struct {
	MessageID   string
	MessageTime sql.NullInt64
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
	if q.MessageID != nil && *q.MessageID != "" {
		return true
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
			Select("message_id", "content", "message_time", "quote").
			Where(map[string]any{"account_id": accountID, "group_id": groupID, "is_deleted": 0}).
			Where("message_id IN ?", msgIDs).
			Find(&targets).Error; err != nil {
			return err
		}

		candidates := make(map[string]quoteCandidate, len(targets))
		reverseTextSet := make(map[string]struct{}, len(targets)*2)
		var reverseTexts []string
		earliestTime := int64(0)
		hasTime := false
		for _, r := range targets {
			src := messageToQuoteSource(r, "")
			if src.Quote != nil && quoteNeedsResolution(src.Quote) {
				candidates[r.MessageID] = quoteCandidate{
					MessageID:   r.MessageID,
					MessageTime: src.MessageTime,
					Quote:       src.Quote,
				}
			}
			for _, t := range quoteSourceTexts(src.Content, src.Quote) {
				if _, ok := reverseTextSet[t]; !ok {
					reverseTextSet[t] = struct{}{}
					reverseTexts = append(reverseTexts, t)
				}
			}
			if src.MessageTime.Valid {
				if !hasTime || src.MessageTime.Int64 < earliestTime {
					earliestTime = src.MessageTime.Int64
					hasTime = true
				}
			}
		}

		if len(reverseTexts) > 0 {
			reverseRows, err := findReverseQuoteCandidates(ctx, tx, accountID, groupID, reverseTexts, reverseTextSet, earliestTime, hasTime)
			if err != nil {
				return err
			}
			for _, cand := range reverseRows {
				if _, exists := candidates[cand.MessageID]; !exists {
					candidates[cand.MessageID] = cand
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

		linked := 0
		for _, cand := range ordered {
			beforeJSON, _ := json.Marshal(cand.Quote)
			resolved, changed, err := resolveQuoteTree(ctx, tx, accountID, groupID, *cand.Quote, quoteBoundary{
				MessageID:   cand.MessageID,
				MessageTime: cand.MessageTime,
			})
			if err != nil {
				return err
			}
			if !changed {
				continue
			}
			afterJSON, _ := json.Marshal(&resolved)
			if string(beforeJSON) == string(afterJSON) {
				continue
			}
			res := tx.gdb(ctx).Model(&models.Message{}).
				Where(map[string]any{"account_id": accountID, "group_id": groupID, "message_id": cand.MessageID}).
				Where("quote = ?::jsonb", string(beforeJSON)).
				Updates(map[string]any{
					"quote":      string(afterJSON),
					"updated_at": models.NowEpochExpr(),
				})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected > 0 {
				linked++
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

func quoteQuotedContentExpr(depth int) string {
	node := "quote"
	for i := 0; i < depth; i++ {
		node = "(" + node + "->'nested')"
	}
	return "(" + node + "->>'quotedContent')"
}

func findReverseQuoteCandidates(
	ctx context.Context,
	tx *Store,
	accountID, groupID string,
	reverseTexts []string,
	reverseTextSet map[string]struct{},
	earliestTime int64,
	hasTime bool,
) ([]quoteCandidate, error) {
	seenPrefixes := make(map[string]struct{}, len(reverseTexts))
	exactIndexPrefixes := make([]string, 0, len(reverseTexts))
	seenTrunc := make(map[string]struct{}, len(reverseTexts))
	truncPatterns := make([]string, 0, len(reverseTexts))
	for _, t := range reverseTexts {
		p := runePrefix(t, quoteTextIndexPrefixLen)
		if _, ok := seenPrefixes[p]; !ok {
			seenPrefixes[p] = struct{}{}
			exactIndexPrefixes = append(exactIndexPrefixes, p)
		}
		if first := runePrefix(t, 1); first != "" {
			pat := escapeLikePattern(first) + "%"
			if _, ok := seenTrunc[pat]; !ok {
				seenTrunc[pat] = struct{}{}
				truncPatterns = append(truncPatterns, pat)
			}
		}
	}

	byID := make(map[string]quoteCandidate)
	runLookup := func(condSQL string, condArgs []any) error {
		q := tx.gdb(ctx).
			Select("message_id", "message_time", "quote").
			Where(map[string]any{"account_id": accountID, "group_id": groupID, "is_deleted": 0}).
			Where("quote IS NOT NULL AND quote <> 'null'::jsonb")
		if hasTime {
			q = q.Where("message_time IS NULL OR message_time >= ?", earliestTime)
		}
		var rows []models.Message
		if err := q.Where(condSQL, condArgs...).Find(&rows).Error; err != nil {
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
			}
		}
		return nil
	}

	// 1. Exact quotedContent matches across depths 0..10 (hits idx_messages_quote_content_depth_N_search).
	exactBranches := make([]string, 0, maxQuoteTreeDepth+1)
	exactArgs := make([]any, 0, (maxQuoteTreeDepth+1)*2)
	for depth := 0; depth <= maxQuoteTreeDepth; depth++ {
		path := quoteQuotedContentExpr(depth)
		exactBranches = append(exactBranches, fmt.Sprintf("(left(%s, %d) IN ? AND %s IN ?)", path, quoteTextIndexPrefixLen, path))
		exactArgs = append(exactArgs, exactIndexPrefixes, reverseTexts)
	}
	if err := runLookup("("+strings.Join(exactBranches, " OR ")+")", exactArgs); err != nil {
		return nil, err
	}

	// 2. Truncated '…' prefix matches across depths 0..10 (hits idx_messages_quote_content_depth_N_truncated_search).
	if len(truncPatterns) > 0 {
		truncBranches := make([]string, 0, (maxQuoteTreeDepth+1)*len(truncPatterns))
		truncArgs := make([]any, 0, len(truncBranches)*2)
		for depth := 0; depth <= maxQuoteTreeDepth; depth++ {
			path := quoteQuotedContentExpr(depth)
			for _, pat := range truncPatterns {
				truncBranches = append(truncBranches, fmt.Sprintf(`(left(%s, %d) LIKE ? ESCAPE '\' AND %s LIKE ? ESCAPE '\' AND %s LIKE '%%…')`, path, quoteTextIndexPrefixLen, path, path))
				truncArgs = append(truncArgs, pat, pat)
			}
		}
		if err := runLookup("("+strings.Join(truncBranches, " OR ")+")", truncArgs); err != nil {
			return nil, err
		}
	}

	out := make([]quoteCandidate, 0, len(byID))
	for _, cand := range byID {
		out = append(out, cand)
	}
	return out, nil
}

func loadQuoteSourceByID(ctx context.Context, tx *Store, accountID, groupID, messageID string) (*quoteSource, error) {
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
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	fallbackName := ""
	if (msg.SenderName == nil || *msg.SenderName == "") && msg.SenderUID != nil && *msg.SenderUID != "" {
		names, err := resolveUserScreenNames(ctx, tx, accountID, []string{*msg.SenderUID})
		if err != nil {
			return nil, err
		}
		fallbackName = names[*msg.SenderUID]
	}
	src := messageToQuoteSource(msg, fallbackName)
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

func findQuoteSourceByContent(
	ctx context.Context,
	tx *Store,
	accountID, groupID, quotedContent, quotedSender string,
	boundary quoteBoundary,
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

	type sourceExpr struct {
		guard    string
		expr     string
		exprArgs []any
	}
	exprs := []sourceExpr{
		{guard: "content IS NOT NULL", expr: "content"},
		{guard: "quote IS NOT NULL AND (quote->>'text') IS NOT NULL", expr: "(quote->>'text')"},
		{guard: "content LIKE '「%'", expr: "split_part(content, ?, -1)", exprArgs: []any{quoteSeparator}},
	}

	byID := make(map[string]models.Message)
	for _, se := range exprs {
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
		q = applyQuoteSourceTextFilter(q, se.expr, se.exprArgs, quotedContent, isPrefix, prefix)

		var rows []models.Message
		if err := q.Order("message_time DESC NULLS LAST").
			Order("message_id DESC").
			Limit(20).
			Find(&rows).Error; err != nil {
			return nil, err
		}
		for _, r := range rows {
			if _, exists := byID[r.MessageID]; !exists {
				byID[r.MessageID] = r
			}
		}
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
	screenNames, err := resolveUserScreenNames(ctx, tx, accountID, missingUIDs)
	if err != nil {
		return nil, err
	}

	var matching []quoteSource
	for _, r := range byID {
		fallbackName := ""
		if r.SenderUID != nil {
			fallbackName = screenNames[*r.SenderUID]
		}
		src := messageToQuoteSource(r, fallbackName)
		if quoteSourcePrecedes(src, boundary) && quoteSourceMatchesContent(src, quotedContent) {
			matching = append(matching, src)
		}
	}
	if len(matching) == 0 {
		return nil, nil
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
				return &matching[i], nil
			}
		}
	}
	if len(matching) == 1 {
		return &matching[0], nil
	}
	return nil, nil
}

func resolveQuoteTree(
	ctx context.Context,
	tx *Store,
	accountID, groupID string,
	root ParsedQuote,
	outerBoundary quoteBoundary,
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
				src, err = loadQuoteSourceByID(ctx, tx, accountID, groupID, *resolved.MessageID)
				if err != nil {
					return node, false, err
				}
				if src != nil && quoteSourcePrecedes(*src, before) && sourceMatchesNode(*src, resolved) {
					if resolved.QuotedContent != "" {
						senderName := ""
						if resolved.Sender != nil {
							senderName = *resolved.Sender
						}
						preferred, err := findQuoteSourceByContent(ctx, tx, accountID, groupID, resolved.QuotedContent, senderName, before)
						if err != nil {
							return node, false, err
						}
						if preferred != nil && preferred.MessageID != src.MessageID {
							src = preferred
							resolved.MessageID = nil
							changed = true
						}
					}
				} else {
					src = nil
				}
				if src == nil && resolved.MessageID != nil {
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
				src, err = findQuoteSourceByContent(ctx, tx, accountID, groupID, resolved.QuotedContent, senderName, before)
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

		if resolved.Nested != nil && depth < maxQuoteTreeDepth {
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
			if !resolvingIDs[src.MessageID] {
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
