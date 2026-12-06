package viewer

import (
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
)

func (s *Server) repairFIDs(r *request) (any, error) {
	ctx := r.Context()
	var total, queued int64
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		// Lock account rows in key order. The legacy collector's active-command
		// unique index independently arbitrates other producers and concurrent claims.
		var accountIDs []string
		if err := tx.Clauses(clause.Locking{Strength: "SHARE"}).
			Model(&models.Account{}).
			Where("owner_user_id = ?", r.owner).
			Order("account_id").
			Pluck("account_id", &accountIDs).Error; err != nil {
			return err
		}
		now := time.Now().Unix()
		if len(accountIDs) > 0 {
			if err := tx.Model(&models.CrawlCommand{}).
				Where("account_id IN ? AND status IN ('pending', 'running') AND expires_at <= ?", accountIDs, now).
				Updates(map[string]any{
					"status":     "expired",
					"error":      gorm.Expr("CASE WHEN status = 'running' THEN 'command expired before collector completed it' ELSE 'command expired before collector claimed it' END"),
					"updated_at": now,
				}).Error; err != nil {
				return err
			}
		}
		type targetRow struct {
			AccountID string `gorm:"column:account_id"`
			GroupID   string `gorm:"column:group_id"`
			N         int64  `gorm:"column:n"`
		}
		var targets []targetRow
		if err := tx.Table("message_assets AS m").
			Joins("JOIN accounts AS a ON a.account_id = m.account_id").
			Where("a.owner_user_id = ? AND m.asset_type = 'fid' AND (m.url IS NULL OR m.url = '')", r.owner).
			Group("m.account_id, m.group_id").
			Order("m.account_id, m.group_id").
			Select("m.account_id, m.group_id, COUNT(*) AS n").
			Scan(&targets).Error; err != nil {
			return err
		}
		queued = int64(len(targets))
		if len(targets) == 0 {
			return nil
		}
		cmds := make([]models.CrawlCommand, 0, len(targets))
		for _, t := range targets {
			total += t.N
			cmds = append(cmds, models.CrawlCommand{
				AccountID:   t.AccountID,
				GroupID:     t.GroupID,
				Kind:        "repair-fids",
				PayloadJSON: "{}",
				Status:      "pending",
				ExpiresAt:   now + 300,
				CreatedAt:   now,
				UpdatedAt:   now,
			})
		}
		return tx.Omit("id").Clauses(clause.OnConflict{DoNothing: true}).CreateInBatches(&cmds, 100).Error
	})
	return object{"ok": true, "total": total, "updated": 0, "failed": 0, "queued": queued}, err
}

func (s *Server) queueStatus(r *request) (any, error) {
	ctx := r.Context()
	db := s.gdb(ctx)
	external := r.URL.Path == "/api/v1/collection/status"
	now, err := dbNowEpoch(ctx, db)
	if err != nil {
		return nil, err
	}
	account := ""
	limit, offset := r.num("limit", 20), r.num("offset", 0)
	if external {
		account = r.q.Get("accountId")
		if account != "" {
			var cnt int64
			if err := db.Model(&models.Account{}).Where("account_id = ? AND owner_user_id = ?", account, r.owner).Count(&cnt).Error; err != nil {
				return nil, err
			}
			if cnt == 0 {
				return nil, accountMissing
			}
		}
	}
	type statusRow struct {
		AccountID        string  `gorm:"column:account_id"`
		Label            *string `gorm:"column:label"`
		ScreenName       *string `gorm:"column:screen_name"`
		Enabled          bool    `gorm:"column:enabled"`
		SessionStatus    string  `gorm:"column:session_status"`
		SessionCheckedAt *int64  `gorm:"column:session_checked_at"`
		BreakerState     string  `gorm:"column:breaker_state"`
		WorkerKey        string  `gorm:"column:worker_key"`
		Online           bool    `gorm:"column:online"`
		WorkerLeaseAct   bool    `gorm:"column:worker_lease_active"`
		LeaseOwner       *string `gorm:"column:lease_owner"`
		LeaseExpiresAt   *int64  `gorm:"column:lease_expires_at"`
		LastBeatAt       *int64  `gorm:"column:last_beat_at"`
		LastRealtimeAt   *int64  `gorm:"column:last_realtime_at"`
		LastPollOKAt     *int64  `gorm:"column:last_poll_ok_at"`
		RequestsLastMin  int     `gorm:"column:requests_last_min"`
		QueueDepth       int64   `gorm:"column:queue_depth"`
		OldestDueAt      *int64  `gorm:"column:oldest_due_at"`
		FailedJobs24h    int64   `gorm:"column:failed_jobs_24h"`
		PendingCommands  int64   `gorm:"column:pending_commands"`
	}
	q := db.Table("accounts AS a").
		Joins("LEFT JOIN worker_heartbeats AS h ON h.worker_key = COALESCE(NULLIF(a.config_id, ''), a.account_id)").
		Joins("LEFT JOIN account_leases AS l ON l.account_id = COALESCE(NULLIF(a.config_id, ''), a.account_id)").
		Joins(`CROSS JOIN LATERAL (
			SELECT COUNT(*) FILTER (WHERE status IN ('queued', 'running', 'paused', 'canceling')) AS depth,
				MIN(next_run_at) FILTER (WHERE status IN ('queued', 'running', 'canceling')) AS oldest,
				COUNT(*) FILTER (WHERE status = 'failed' AND COALESCE(finished_at, updated_at, 0) >= ? - 86400) AS failed
			FROM history_jobs WHERE account_id = a.account_id
		) AS j`, now).
		Where("a.owner_user_id = ? AND a.archived_at IS NULL", r.owner)
	if external && account != "" {
		q = q.Where("a.account_id = ?", account)
	}
	q = q.Select(`a.account_id, a.label, a.screen_name, a.enabled = 1 AS enabled, a.session_status, a.session_checked_at,
		COALESCE(h.breaker_state, 'unknown') AS breaker_state,
		COALESCE(NULLIF(a.config_id, ''), a.account_id) AS worker_key,
		COALESCE(?::bigint - h.last_beat_at <= 90, false) AS online,
		COALESCE(l.expires_at > ?, false) AS worker_lease_active,
		CASE WHEN l.expires_at > ? THEN l.owner END AS lease_owner,
		l.expires_at, h.last_beat_at, h.last_realtime_at, h.last_poll_ok_at,
		COALESCE(h.requests_last_min, 0) AS requests_last_min,
		j.depth AS queue_depth, j.oldest AS oldest_due_at, j.failed AS failed_jobs_24h,
		(SELECT COUNT(*) FROM crawl_commands c WHERE c.account_id = a.account_id AND c.status = 'pending' AND c.expires_at > ?) AS pending_commands`, now, now, now, now).
		Order("a.account_id")
	if external {
		q = q.Limit(limit + 1).Offset(offset)
	}
	var scanned []statusRow
	if err := q.Scan(&scanned).Error; err != nil {
		return nil, err
	}
	rows := make([]object, 0, len(scanned))
	for _, a := range scanned {
		item := object{
			"accountId":         a.AccountID,
			"label":             a.Label,
			"screenName":        a.ScreenName,
			"enabled":           a.Enabled,
			"sessionStatus":     a.SessionStatus,
			"sessionCheckedAt":  a.SessionCheckedAt,
			"breakerState":      a.BreakerState,
			"workerKey":         a.WorkerKey,
			"online":            a.Online,
			"workerLeaseActive": a.WorkerLeaseAct,
			"leaseOwner":        a.LeaseOwner,
			"leaseExpiresAt":    a.LeaseExpiresAt,
			"lastBeatAt":        a.LastBeatAt,
			"lastRealtimeAt":    a.LastRealtimeAt,
			"lastPollOkAt":      a.LastPollOKAt,
			"requestsLastMin":   a.RequestsLastMin,
			"queueDepth":        a.QueueDepth,
			"oldestDueAt":       a.OldestDueAt,
			"failedJobs24h":     a.FailedJobs24h,
			"pendingCommands":   a.PendingCommands,
		}
		if external {
			delete(item, "workerKey")
			delete(item, "leaseOwner")
			delete(item, "leaseExpiresAt")
			if a.Label == nil {
				item["label"] = ""
			}
		}
		rows = append(rows, item)
	}
	result := object{"now": now, "staleAfterSeconds": 90}
	if external {
		more := len(rows) > limit
		var next any
		if more {
			rows = rows[:limit]
			if offset+limit <= 10000 {
				next = offset + limit
			}
		}
		result["pagination"] = object{"truncated": more, "nextOffset": next}
	}
	result["accounts"] = rows
	return result, nil
}
