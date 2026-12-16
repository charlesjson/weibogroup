package collector

import (
	"context"
	"encoding/json"
	"fmt"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"weibogroup/internal/models"
)

type HistoryJobFence struct {
	Owner           string
	ClaimGeneration int
}

const historyJobSelectCols = `
	id, account_id, group_id, status, job_kind, request_count, requested_pages,
	interval_seconds, duration_seconds, fetched_count, saved_count, attempts, pages_done,
	exhausted <> 0 AS exhausted, COALESCE(cursor_mid, '') AS cursor_mid, COALESCE(target_mid, '') AS target_mid, session_id,
	payload_json, claim_generation, started_at, updated_at, created_at, next_run_at,
	COALESCE(completion_reason, '') AS completion_reason, COALESCE(error, '') AS error
`

func HistoryFutureScheduleGraceSeconds() int {
	return max(3600, max(GapRequeueMaxDelay+60, SessionFailureCD+3600))
}

func (s *Store) findOneHistoryJob(ctx context.Context, apply func(*gorm.DB) *gorm.DB) (*HistoryJobRecord, error) {
	var j HistoryJobRecord
	q := apply(s.gdb(ctx).Model(&models.HistoryJob{}))
	err := q.Select(historyJobSelectCols).Take(&j).Error
	if models.IsNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	return &j, nil
}

func (s *Store) GetHistoryJob(ctx context.Context, id int64) (*HistoryJobRecord, error) {
	return s.findOneHistoryJob(ctx, func(q *gorm.DB) *gorm.DB {
		return q.Where("id = ?", id)
	})
}

func (s *Store) GetHistoryJobStatus(ctx context.Context, id int64) (string, error) {
	var st string
	err := s.gdb(ctx).Model(&models.HistoryJob{}).
		Where("id = ?", id).
		Select("status").
		Take(&st).Error
	if models.IsNotFound(err) {
		return "", nil
	}
	return st, err
}

func (s *Store) GetActiveCatchupJobForSession(ctx context.Context, sessionID int64) (*HistoryJobRecord, error) {
	return s.findOneHistoryJob(ctx, func(q *gorm.DB) *gorm.DB {
		return q.Where("session_id = ? AND job_kind = 'catchup' AND status IN ('queued', 'running', 'paused', 'canceling')", sessionID).Order("id DESC")
	})
}

func (s *Store) GetActiveHistoryJobForKind(ctx context.Context, accountID, groupID, kind string) (*HistoryJobRecord, error) {
	return s.findOneHistoryJob(ctx, func(q *gorm.DB) *gorm.DB {
		return q.Where("account_id = ? AND group_id = ? AND job_kind = ? AND status IN ('queued', 'running', 'paused', 'canceling')", accountID, groupID, kind).Order("id DESC")
	})
}

func (s *Store) HasCompletedInitialBackfillJob(ctx context.Context, accountID, groupID string) (bool, error) {
	var exists int
	err := s.gdb(ctx).Model(&models.HistoryJob{}).
		Select("1").
		Where("account_id = ? AND group_id = ? AND job_kind = 'initial-backfill' AND status = 'succeeded'", accountID, groupID).
		Limit(1).
		Take(&exists).Error
	if models.IsNotFound(err) {
		return false, nil
	}
	return err == nil, err
}

func (s *Store) EnqueueInitialBackfillJob(ctx context.Context, accountID, groupID string, requestCount, requestedPages int) (*HistoryJobRecord, error) {
	existing, err := s.GetActiveHistoryJobForKind(ctx, accountID, groupID, "initial-backfill")
	if err != nil || existing != nil {
		return existing, err
	}
	rc := ClampQueryMessagesCount(requestCount, 20)
	rp := max(1, min(requestedPages, 10000))
	cursorMid, err := s.HistoryCursor(ctx, accountID, groupID)
	if err != nil {
		return nil, err
	}
	payload, _ := json.Marshal(map[string]int{"pageBudget": rp})
	now, err := s.CurrentEpoch(ctx)
	if err != nil {
		return nil, err
	}
	rec := models.HistoryJob{
		AccountID:       accountID,
		GroupID:         groupID,
		Status:          "queued",
		JobKind:         "initial-backfill",
		RequestCount:    rc,
		RequestedPages:  rp,
		IntervalSeconds: 6,
		CursorMID:       &cursorMid,
		PayloadJSON:     payload,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	res := s.gdb(ctx).Select(
		"AccountID", "GroupID", "Status", "JobKind", "RequestCount", "RequestedPages",
		"IntervalSeconds", "FetchedCount", "SavedCount", "Exhausted", "CursorMID",
		"PayloadJSON", "Error", "CreatedAt", "StartedAt", "FinishedAt", "UpdatedAt",
	).Clauses(clause.OnConflict{DoNothing: true}).Create(&rec)
	if res.Error != nil {
		return nil, res.Error
	}
	return s.GetActiveHistoryJobForKind(ctx, accountID, groupID, "initial-backfill")
}

func (s *Store) EnqueueProfileSyncJob(ctx context.Context, accountID, groupID string, intervalSec int, nextRunDelaySec int) (*HistoryJobRecord, error) {
	existing, err := s.GetActiveHistoryJobForKind(ctx, accountID, groupID, "profile-sync")
	if err != nil || existing != nil {
		return existing, err
	}
	iv := max(1, min(intervalSec, 86400))
	delay := max(0, nextRunDelaySec)
	payload, _ := json.Marshal(map[string]int{"intervalSeconds": iv})
	now, err := s.CurrentEpoch(ctx)
	if err != nil {
		return nil, err
	}
	rec := models.HistoryJob{
		AccountID:       accountID,
		GroupID:         groupID,
		Status:          "queued",
		JobKind:         "profile-sync",
		RequestCount:    0,
		RequestedPages:  1,
		IntervalSeconds: iv,
		PayloadJSON:     payload,
		NextRunAt:       now + int64(delay),
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	res := s.gdb(ctx).Select(
		"AccountID", "GroupID", "Status", "JobKind", "RequestCount", "RequestedPages",
		"IntervalSeconds", "FetchedCount", "SavedCount", "Exhausted", "CursorMID",
		"PayloadJSON", "NextRunAt", "Error", "CreatedAt", "StartedAt", "FinishedAt", "UpdatedAt",
	).Clauses(clause.OnConflict{DoNothing: true}).Create(&rec)
	if res.Error != nil {
		return nil, res.Error
	}
	return s.GetActiveHistoryJobForKind(ctx, accountID, groupID, "profile-sync")
}

func (s *Store) EnqueueCatchupJob(ctx context.Context, accountID, groupID, cursorMID, targetMID string, sessionID int64, requestCount, nextRunDelaySec int) (*HistoryJobRecord, error) {
	if !IsMessageID(cursorMID) || !IsMessageID(targetMID) || CompareMID(cursorMID, targetMID) < 0 {
		return nil, fmt.Errorf("invalid catchup range %s..%s", targetMID, cursorMID)
	}
	rc := ClampQueryMessagesCount(requestCount, 20)
	delay := max(0, nextRunDelaySec)
	sessID := int(sessionID)
	for attempt := 0; attempt < 3; attempt++ {
		if existing, err := s.GetActiveCatchupJobForSession(ctx, sessionID); err != nil || existing != nil {
			return existing, err
		}
		now, err := s.CurrentEpoch(ctx)
		if err != nil {
			return nil, err
		}
		rec := models.HistoryJob{
			AccountID:      accountID,
			GroupID:        groupID,
			Status:         "queued",
			JobKind:        "catchup",
			RequestCount:   rc,
			RequestedPages: 0,
			CursorMID:      &cursorMID,
			TargetMID:      &targetMID,
			SessionID:      &sessID,
			NextRunAt:      now + int64(delay),
			CreatedAt:      now,
			UpdatedAt:      now,
		}
		res := s.gdb(ctx).Select(
			"AccountID", "GroupID", "Status", "JobKind", "RequestCount", "RequestedPages",
			"FetchedCount", "SavedCount", "Exhausted", "CursorMID", "TargetMID", "SessionID",
			"NextRunAt", "Error", "CreatedAt", "StartedAt", "FinishedAt", "UpdatedAt",
		).Clauses(clause.OnConflict{DoNothing: true}).Create(&rec)
		if res.Error != nil {
			return nil, res.Error
		}
		if created, gerr := s.GetActiveCatchupJobForSession(ctx, sessionID); gerr == nil && created != nil {
			return created, nil
		}
	}
	return nil, fmt.Errorf("could not establish active catch-up job for session %d", sessionID)
}

// GetCatchupSessionStats batch-loads active status and terminal catchup job counts for a set of sessions.
func (s *Store) GetCatchupSessionStats(ctx context.Context, sessionIDs []int64) (map[int64]bool, map[int64]int, error) {
	activeSet := make(map[int64]bool, len(sessionIDs))
	terminalCounts := make(map[int64]int, len(sessionIDs))
	if len(sessionIDs) == 0 {
		return activeSet, terminalCounts, nil
	}
	type statRow struct {
		SessionID     int64 `gorm:"column:session_id"`
		HasActive     bool  `gorm:"column:has_active"`
		TerminalCount int   `gorm:"column:terminal_count"`
	}
	var rows []statRow
	err := s.gdb(ctx).Model(&models.HistoryJob{}).
		Select("session_id, bool_or(status IN ('queued', 'running', 'paused', 'canceling')) AS has_active, COUNT(*) FILTER (WHERE status IN ('succeeded', 'failed', 'canceled')) AS terminal_count").
		Where("session_id IN ? AND job_kind = 'catchup'", sessionIDs).
		Group("session_id").
		Scan(&rows).Error
	if err != nil {
		return nil, nil, err
	}
	for _, r := range rows {
		if r.HasActive {
			activeSet[r.SessionID] = true
		}
		if r.TerminalCount > 0 {
			terminalCounts[r.SessionID] = r.TerminalCount
		}
	}
	return activeSet, terminalCounts, nil
}

const historyJobMaxDelayCaseExpr = `CASE
	WHEN job_kind = 'catchup' THEN ?
	WHEN job_kind IN ('manual', 'initial-backfill', 'backfill') THEN greatest(interval_seconds, 1) + ?
	ELSE greatest(interval_seconds, 3600) + ?
END`

func (s *Store) ClaimDueHistoryJob(ctx context.Context, accountID, owner string, onlyCanceling bool) (*HistoryJobRecord, error) {
	suspiciousGrace := HistoryFutureScheduleGraceSeconds()
	suspiciousLease := max(HistoryLeaseSec+60, 600)
	statusFilter := `status IN ('queued', 'running', 'canceling')`
	if onlyCanceling {
		statusFilter = `status = 'canceling'`
	}
	var out *HistoryJobRecord
	err := s.withTx(ctx, func(tx *Store) error {
		var id int64
		err := tx.gdb(ctx).Model(&models.HistoryJob{}).
			Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
			Where("account_id = ? AND "+statusFilter+` AND (
				status = 'canceling'
				OR next_run_at <= `+nowEpochExpr+`
				OR (
					status IN ('queued', 'running')
					AND (status = 'queued' OR lease_owner IS NULL OR lease_expires_at <= `+nowEpochExpr+`)
					AND next_run_at > `+nowEpochExpr+` + `+historyJobMaxDelayCaseExpr+`
				)
			) AND (lease_expires_at IS NULL OR lease_expires_at <= `+nowEpochExpr+` OR lease_owner = ? OR lease_expires_at > `+nowEpochExpr+` + ?)`,
				accountID, suspiciousGrace, suspiciousGrace, suspiciousGrace, owner, suspiciousLease).
			Select("id").
			Order(`CASE
				WHEN status = 'canceling' THEN 0
				WHEN job_kind = 'catchup' THEN 1
				WHEN job_kind = 'manual' THEN 2
				WHEN job_kind IN ('initial-backfill', 'backfill') THEN 3
				ELSE 4
			END, next_run_at ASC, updated_at ASC, id ASC`).
			Limit(1).
			Take(&id).Error
		if models.IsNotFound(err) {
			return nil
		}
		if err != nil {
			return err
		}
		if err := tx.gdb(ctx).Model(&models.HistoryJob{}).
			Where("id = ?", id).
			Updates(map[string]any{
				"status":           gorm.Expr("CASE WHEN status = 'queued' THEN 'running' ELSE status END"),
				"started_at":       gorm.Expr("COALESCE(started_at, " + nowEpochExpr + ")"),
				"lease_owner":      owner,
				"lease_expires_at": gorm.Expr(nowEpochExpr+" + ?", HistoryLeaseSec),
				"claim_generation": gorm.Expr("claim_generation + 1"),
				"finished_at":      nil,
				"error":            nil,
				"updated_at":       gorm.Expr(nowEpochExpr),
			}).Error; err != nil {
			return err
		}
		out, err = tx.GetHistoryJob(ctx, id)
		return err
	})
	return out, err
}

func historyJobFence(q *gorm.DB, id int64, fence HistoryJobFence) *gorm.DB {
	return q.Where("id = ? AND lease_owner = ? AND claim_generation = ? AND lease_expires_at > "+nowEpochExpr, id, fence.Owner, fence.ClaimGeneration)
}

func (s *Store) ReleaseHistoryJob(
	ctx context.Context,
	id int64,
	fence HistoryJobFence,
	nextRunDelaySec int,
	fetchedCount, savedCount, pagesDone, attempts int,
	cursorMID *string,
	payloadJSON []byte,
) (bool, error) {
	updates := map[string]any{
		"lease_owner":      nil,
		"lease_expires_at": nil,
		"next_run_at":      gorm.Expr(nowEpochExpr+" + ?", max(0, nextRunDelaySec)),
		"fetched_count":    fetchedCount,
		"saved_count":      savedCount,
		"pages_done":       pagesDone,
		"attempts":         attempts,
		"updated_at":       gorm.Expr(nowEpochExpr),
	}
	if cursorMID != nil {
		updates["cursor_mid"] = *cursorMID
	}
	if payloadJSON != nil {
		updates["payload_json"] = string(payloadJSON)
	}
	res := historyJobFence(s.gdb(ctx).Model(&models.HistoryJob{}), id, fence).
		Where("status IN ('running', 'canceling')").
		Updates(updates)
	if res.Error != nil {
		return false, res.Error
	}
	return res.RowsAffected > 0, nil
}

func (s *Store) finishHistoryJob(
	ctx context.Context,
	id int64,
	fence HistoryJobFence,
	extraWhere string,
	extraArgs []any,
	updates map[string]any,
) (*HistoryJobRecord, error) {
	updates["lease_owner"] = nil
	updates["lease_expires_at"] = nil
	updates["finished_at"] = gorm.Expr(nowEpochExpr)
	updates["updated_at"] = gorm.Expr(nowEpochExpr)
	res := historyJobFence(s.gdb(ctx).Model(&models.HistoryJob{}), id, fence).
		Where(extraWhere, extraArgs...).
		Updates(updates)
	if res.Error != nil {
		return nil, res.Error
	}
	if res.RowsAffected == 0 {
		return nil, nil
	}
	return s.GetHistoryJob(ctx, id)
}

func (s *Store) CompleteHistoryJob(
	ctx context.Context,
	id int64,
	fence HistoryJobFence,
	fetchedCount, savedCount int,
	exhausted bool,
	cursorMID *string,
	pagesDone *int,
	completionReason string,
) (*HistoryJobRecord, error) {
	exh := 0
	if exhausted {
		exh = 1
	}
	updates := map[string]any{
		"status":            "succeeded",
		"fetched_count":     fetchedCount,
		"saved_count":       savedCount,
		"exhausted":         exh,
		"completion_reason": nullIfEmpty(completionReason),
		"error":             nil,
	}
	if cursorMID != nil {
		updates["cursor_mid"] = *cursorMID
	}
	if pagesDone != nil {
		updates["pages_done"] = *pagesDone
	}
	return s.finishHistoryJob(
		ctx, id, fence,
		"status = 'running' AND (job_kind <> 'catchup' OR COALESCE(?::text, '') = 'target-reached')",
		[]any{nullIfEmpty(completionReason)},
		updates,
	)
}

func (s *Store) FailHistoryJob(
	ctx context.Context,
	id int64,
	fence HistoryJobFence,
	errText, completionReason string,
	cursorMID *string,
	fetchedCount, savedCount, pagesDone, attempts *int,
) (*HistoryJobRecord, error) {
	if len(errText) > 512 {
		errText = errText[:512]
	}
	if completionReason == "" {
		completionReason = "error"
	}
	updates := map[string]any{
		"status":            "failed",
		"error":             errText,
		"completion_reason": completionReason,
	}
	if cursorMID != nil {
		updates["cursor_mid"] = *cursorMID
	}
	if fetchedCount != nil {
		updates["fetched_count"] = *fetchedCount
	}
	if savedCount != nil {
		updates["saved_count"] = *savedCount
	}
	if pagesDone != nil {
		updates["pages_done"] = *pagesDone
	}
	if attempts != nil {
		updates["attempts"] = *attempts
	}
	return s.finishHistoryJob(ctx, id, fence, "status = 'running'", nil, updates)
}

func (s *Store) MarkHistoryJobCanceled(ctx context.Context, id int64, fence HistoryJobFence, fetchedCount, savedCount int, cursorMID *string) (*HistoryJobRecord, error) {
	updates := map[string]any{
		"status":            "canceled",
		"fetched_count":     fetchedCount,
		"saved_count":       savedCount,
		"completion_reason": "operator",
	}
	if cursorMID != nil {
		updates["cursor_mid"] = *cursorMID
	}
	return s.finishHistoryJob(ctx, id, fence, "status = 'canceling'", nil, updates)
}

func (s *Store) ExpireOverdueDurationJobs(ctx context.Context, accountID string) ([]*HistoryJobRecord, error) {
	var out []*HistoryJobRecord
	err := s.withTx(ctx, func(tx *Store) error {
		var ids []int64
		if err := tx.gdb(ctx).Model(&models.HistoryJob{}).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("account_id = ? AND status = 'running' AND job_kind <> 'catchup' AND duration_seconds > 0 AND started_at IS NOT NULL AND started_at + duration_seconds <= "+nowEpochExpr+" AND (lease_owner IS NULL OR lease_expires_at <= "+nowEpochExpr+")", accountID).
			Pluck("id", &ids).Error; err != nil || len(ids) == 0 {
			return err
		}
		if err := tx.gdb(ctx).Model(&models.HistoryJob{}).
			Where("id IN ?", ids).
			Updates(map[string]any{
				"status":            "succeeded",
				"completion_reason": "duration",
				"lease_owner":       nil,
				"lease_expires_at":  nil,
				"finished_at":       gorm.Expr(nowEpochExpr),
				"updated_at":        gorm.Expr(nowEpochExpr),
			}).Error; err != nil {
			return err
		}
		return tx.gdb(ctx).Model(&models.HistoryJob{}).
			Where("id IN ?", ids).
			Select(historyJobSelectCols).
			Scan(&out).Error
	})
	return out, err
}

func (s *Store) ReconcileClockSkewedHistoryJobs(ctx context.Context, accountID string, graceSec int) ([]*HistoryJobRecord, error) {
	if graceSec < 60 {
		graceSec = 60
	}
	const writeAllow = 60
	var out []*HistoryJobRecord
	err := s.withTx(ctx, func(tx *Store) error {
		skewCond := fmt.Sprintf(`(
			created_at > `+nowEpochExpr+` + %d OR started_at > `+nowEpochExpr+` + %d OR updated_at > `+nowEpochExpr+` + %d
			OR next_run_at > `+nowEpochExpr+` + `+historyJobMaxDelayCaseExpr+`
			OR lease_expires_at > `+nowEpochExpr+` + ?
		)`, writeAllow, writeAllow, writeAllow)
		var ids []int64
		if err := tx.gdb(ctx).Model(&models.HistoryJob{}).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("account_id = ? AND status IN ('queued', 'running', 'paused', 'canceling') AND "+skewCond, accountID, graceSec, graceSec, graceSec, graceSec).
			Pluck("id", &ids).Error; err != nil || len(ids) == 0 {
			return err
		}
		nextRunExpr := fmt.Sprintf(`CASE
			WHEN created_at > `+nowEpochExpr+` + %d OR started_at > `+nowEpochExpr+` + %d OR updated_at > `+nowEpochExpr+` + %d
				OR next_run_at > `+nowEpochExpr+` + `+historyJobMaxDelayCaseExpr+`
			THEN least(next_run_at, `+nowEpochExpr+`)
			ELSE next_run_at
		END`, writeAllow, writeAllow, writeAllow)
		if err := tx.gdb(ctx).Model(&models.HistoryJob{}).
			Where("id IN ?", ids).
			Updates(map[string]any{
				"created_at":       gorm.Expr("least(created_at, " + nowEpochExpr + ")"),
				"started_at":       gorm.Expr("CASE WHEN started_at > " + nowEpochExpr + " THEN " + nowEpochExpr + " ELSE started_at END"),
				"next_run_at":      gorm.Expr(nextRunExpr, graceSec, graceSec, graceSec),
				"lease_owner":      gorm.Expr("CASE WHEN lease_expires_at > "+nowEpochExpr+" + ? THEN NULL ELSE lease_owner END", graceSec),
				"lease_expires_at": gorm.Expr("CASE WHEN lease_expires_at > "+nowEpochExpr+" + ? THEN NULL ELSE lease_expires_at END", graceSec),
				"updated_at":       gorm.Expr(nowEpochExpr),
			}).Error; err != nil {
			return err
		}
		return tx.gdb(ctx).Model(&models.HistoryJob{}).
			Where("id IN ?", ids).
			Select(historyJobSelectCols).
			Scan(&out).Error
	})
	return out, err
}
