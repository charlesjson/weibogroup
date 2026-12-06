package collector

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"weibogroup/internal/models"
)

const (
	quoteClaimLeaseSec  = 30
	quoteBaseBackoffSec = 60
	quoteMaxBackoffExp  = 6
)

type claimedQuoteRepair struct {
	ID        int64  `gorm:"column:id"`
	AccountID string `gorm:"column:account_id"`
	GroupID   string `gorm:"column:group_id"`
	MessageID string `gorm:"column:message_id"`
	Revision  int    `gorm:"column:revision"`
	Attempts  int    `gorm:"column:attempts"`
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

	var jobs []claimedQuoteRepair
	err = s.withTx(ctx, func(tx *Store) error {
		if err := tx.gdb(ctx).Model(&models.QuoteRepairJob{}).
			Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
			Where("next_run_at <= " + nowEpochExpr).
			Select("id, account_id, group_id, message_id, revision, attempts").
			Order("next_run_at ASC, id ASC").
			Limit(limit).
			Scan(&jobs).Error; err != nil {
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
			Update("next_run_at", gorm.Expr(nowEpochExpr+" + ?", quoteClaimLeaseSec)).Error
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
	batches := make(map[groupKey][]claimedQuoteRepair)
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
					"next_run_at": gorm.Expr(nowEpochExpr+" + (? * (1 << LEAST(attempts, ?)))", quoteBaseBackoffSec, quoteMaxBackoffExp),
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
			Update("next_run_at", gorm.Expr(nowEpochExpr)).Error
	}
	return repaired, deferred, nil
}

func (s *Store) processQuoteBatchTx(ctx context.Context, accountID, groupID string, batch []claimedQuoteRepair, budgetMs int) error {
	return s.withTx(ctx, func(tx *Store) error {
		var ignored string
		if err := tx.gdb(ctx).Table("(SELECT 1) AS _").Select("set_config('statement_timeout', ?, true)", fmt.Sprintf("%dms", budgetMs)).Scan(&ignored).Error; err != nil {
			return err
		}
		msgIDs := make([]string, len(batch))
		for i, j := range batch {
			msgIDs[i] = j.MessageID
		}
		type msgRow struct {
			ID      string         `gorm:"column:message_id"`
			Content sql.NullString `gorm:"column:content"`
			Ts      sql.NullInt64  `gorm:"column:message_time"`
			QuoteB  []byte         `gorm:"column:quote"`
		}
		var targets []msgRow
		if err := tx.gdb(ctx).Model(&models.Message{}).
			Where("account_id = ? AND group_id = ? AND is_deleted = 0 AND message_id IN ?", accountID, groupID, msgIDs).
			Select("message_id, content, message_time, quote").
			Scan(&targets).Error; err != nil {
			return err
		}

		linked := 0
		for _, r := range targets {
			if !r.Content.Valid || len(r.QuoteB) == 0 {
				continue
			}
			var q ParsedQuote
			if json.Unmarshal(r.QuoteB, &q) != nil {
				continue
			}
			if resolveForwardQuoteNode(ctx, tx, accountID, groupID, r.ID, r.Ts, &q) {
				qb, _ := json.Marshal(&q)
				res := tx.gdb(ctx).Model(&models.Message{}).
					Where("account_id = ? AND group_id = ? AND message_id = ? AND quote IS DISTINCT FROM ?::jsonb", accountID, groupID, r.ID, string(qb)).
					Updates(map[string]any{
						"quote":      string(qb),
						"updated_at": gorm.Expr(nowEpochExpr),
					})
				if res.Error != nil {
					return res.Error
				}
				if res.RowsAffected > 0 {
					linked++
				}
			}
		}

		if linked > 0 {
			_ = tx.gdb(ctx).Model(&models.Group{}).
				Where("account_id = ? AND group_id = ?", accountID, groupID).
				Update("quote_revision", gorm.Expr("quote_revision + 1")).Error
		}

		for _, j := range batch {
			res := tx.gdb(ctx).Where("id = ? AND revision = ?", j.ID, j.Revision).Delete(&models.QuoteRepairJob{})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected == 0 {
				_ = tx.gdb(ctx).Model(&models.QuoteRepairJob{}).
					Where("id = ? AND revision <> ?", j.ID, j.Revision).
					Update("next_run_at", gorm.Expr(nowEpochExpr)).Error
			}
		}
		return nil
	})
}

func resolveForwardQuoteNode(ctx context.Context, tx *Store, accountID, groupID, citingMID string, citingTime sql.NullInt64, node *ParsedQuote) bool {
	changed := false
	if node.Nested != nil {
		if resolveForwardQuoteNode(ctx, tx, accountID, groupID, citingMID, citingTime, node.Nested) {
			changed = true
		}
	}
	if node.MessageID == nil && node.QuotedContent != "" && !mediaPlaceholders[strings.TrimSpace(node.QuotedContent)] {
		q := tx.gdb(ctx).Table("messages AS m").
			Where("m.account_id = ? AND m.group_id = ? AND m.is_deleted = 0 AND m.recall_placeholder = 0 AND m.message_id <> ? AND m.content = ?", accountID, groupID, citingMID, node.QuotedContent)
		if node.Sender != nil && *node.Sender != "" {
			q = q.Where("m.sender_name = ?", *node.Sender)
		}
		if citingTime.Valid {
			q = q.Where("COALESCE(m.message_time, 0) <= ?", citingTime.Int64)
		}
		var match struct {
			MessageID  string         `gorm:"column:message_id"`
			SenderUID  sql.NullString `gorm:"column:sender_uid"`
			SenderName sql.NullString `gorm:"column:sender_name"`
		}
		err := q.Select("m.message_id, m.sender_uid, m.sender_name").
			Order("COALESCE(m.message_time, 0) DESC, " + models.MessageIDOrder + " DESC").
			Limit(1).
			Take(&match).Error
		if err == nil && match.MessageID != "" {
			node.MessageID = &match.MessageID
			if (node.SenderUID == nil || *node.SenderUID == "") && match.SenderUID.Valid && match.SenderUID.String != "" {
				v := match.SenderUID.String
				node.SenderUID = &v
			}
			if (node.Sender == nil || *node.Sender == "") && match.SenderName.Valid && match.SenderName.String != "" {
				v := match.SenderName.String
				node.Sender = &v
			}
			changed = true
		}
	}
	return changed
}
