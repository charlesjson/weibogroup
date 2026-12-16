package viewer

import (
	"context"
	"encoding/json"
	"strconv"
	"strings"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
	"weibogroup/internal/realtime"
)

func (s *Server) registerCollectionWrites() {
	for _, p := range []string{"/api/ui", "/api/v1"} {
		s.route("read-state", "POST", p+"/accounts/{accountId}/groups/{groupId}/read-position", s.markRead)
		s.route("read-state", "POST", p+"/accounts/{accountId}/groups/{groupId}/read-all", s.markGroupAllRead)
		s.route("read-state", "POST", p+"/accounts/{accountId}/groups/{groupId}/special-follows/read", s.markSpecialFollowRead)
	}
	for _, p := range []string{"/api/v1/history-jobs", "/api/ui/history/jobs"} {
		s.route("history-control", "POST", p, s.controlHistory)
	}
	for _, p := range []string{"/api/v1/history-jobs", "/api/admin/history/jobs"} {
		s.route("history-control", "POST", p+"/backfill", s.controlHistory)
		for _, action := range []string{"pause", "resume", "cancel", "retry"} {
			s.route("history-control", "POST", p+"/{id}/"+action, s.controlHistory)
		}
	}
	for _, p := range []string{"/api/v1", "/api/admin"} {
		s.route("history-control", "POST", p+"/accounts/{accountId}/groups/{groupId}/profile-sync", s.controlHistory)
	}
}

func readStateGorm(ctx context.Context, db *gorm.DB, owner, account, group string, cfg messageFilterConfig) (object, error) {
	var row struct {
		ReadMessageID        *string `gorm:"column:read_message_id"`
		ReadMessageTime      *int64  `gorm:"column:read_message_time"`
		UnreadCount          int64   `gorm:"column:unread_count"`
		FirstUnreadMessageID *string `gorm:"column:first_unread_message_id"`
	}
	q := db.WithContext(ctx)
	unreadSQL, unreadArgs := groupUnreadSelect(q, cfg)
	err := q.Table("groups AS g").
		Joins("JOIN accounts AS a ON a.account_id = g.account_id").
		Joins("LEFT JOIN group_read_positions AS rp ON rp.owner_user_id = a.owner_user_id AND rp.account_id = g.account_id AND rp.group_id = g.group_id").
		Joins("LEFT JOIN group_message_counts AS c ON c.account_id = g.account_id AND c.group_id = g.group_id").
		Where("a.owner_user_id = ? AND g.account_id = ? AND g.group_id = ?", owner, account, group).
		Select("rp.message_id AS read_message_id, rp.message_time AS read_message_time, "+unreadSQL, unreadArgs...).
		Take(&row).Error
	if err != nil {
		return nil, err
	}
	return object{
		"readMessageId":        row.ReadMessageID,
		"readMessageTime":      row.ReadMessageTime,
		"unreadCount":          row.UnreadCount,
		"firstUnreadMessageId": row.FirstUnreadMessageID,
	}, nil
}

func upsertGroupReadPosition(tx *gorm.DB, pos models.GroupReadPosition) (bool, error) {
	res := tx.Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "owner_user_id"}, {Name: "account_id"}, {Name: "group_id"}},
		DoUpdates: clause.Assignments(map[string]any{
			"message_id":   gorm.Expr("excluded.message_id"),
			"message_time": gorm.Expr("excluded.message_time"),
		}),
		Where: clause.Where{Exprs: []clause.Expression{
			clause.Expr{SQL: "(group_read_positions.message_time, " + models.MessageIDOrderFor("group_read_positions.message_id") + ", group_read_positions.message_id) < (excluded.message_time, " + models.MessageIDOrderFor("excluded.message_id") + ", excluded.message_id)"},
		}},
	}).Create(&pos)
	return res.RowsAffected > 0, res.Error
}

func (s *Server) markRead(r *request) (any, error) {
	ctx := r.Context()
	a, g := r.PathValue("accountId"), r.PathValue("groupId")
	var state object
	var advanced bool
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		var cand struct {
			OwnerUserID string `gorm:"column:owner_user_id"`
			AccountID   string `gorm:"column:account_id"`
			GroupID     string `gorm:"column:group_id"`
			MessageID   string `gorm:"column:message_id"`
			MessageTime int64  `gorm:"column:message_time"`
		}
		err := tx.Table("messages AS m").
			Joins("JOIN accounts AS a ON a.account_id = m.account_id").
			Where("a.owner_user_id = ? AND m.account_id = ? AND m.group_id = ? AND m.message_id = ? AND m.is_deleted = 0", r.owner, a, g, r.body["messageId"]).
			Select("a.owner_user_id, m.account_id, m.group_id, m.message_id, COALESCE(m.message_time, 0) AS message_time").
			Take(&cand).Error
		if isNotFound(err) {
			return apiError{404, "MESSAGE_NOT_FOUND", "Message not found"}
		}
		if err != nil {
			return err
		}
		advanced, err = upsertGroupReadPosition(tx, models.GroupReadPosition{
			OwnerUserID: cand.OwnerUserID,
			AccountID:   cand.AccountID,
			GroupID:     cand.GroupID,
			MessageID:   cand.MessageID,
			MessageTime: cand.MessageTime,
		})
		if err != nil {
			return err
		}
		state, err = readStateGorm(ctx, tx, r.owner, a, g, s.loadMessageFilterConfig(ctx, r.owner))
		if isNotFound(err) {
			return apiError{404, "GROUP_NOT_FOUND", "Group not found"}
		}
		return err
	})
	if err == nil && advanced {
		source := "read-position"
		s.emit(realtime.Event{Type: realtime.GroupUpdated, AccountID: a, GroupID: g, Source: &source})
	}
	return state, err
}

func (s *Server) markGroupAllRead(r *request) (any, error) {
	ctx := r.Context()
	a, g := r.PathValue("accountId"), r.PathValue("groupId")
	var state object
	var advanced bool
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		var ownerCheck struct {
			OwnerUserID string `gorm:"column:owner_user_id"`
		}
		err := tx.Table("groups AS g").
			Joins("JOIN accounts AS a ON a.account_id = g.account_id").
			Where("a.owner_user_id = ? AND g.account_id = ? AND g.group_id = ?", r.owner, a, g).
			Select("a.owner_user_id").
			Take(&ownerCheck).Error
		if isNotFound(err) {
			return apiError{404, "GROUP_NOT_FOUND", "Group not found"}
		}
		if err != nil {
			return err
		}
		var latest struct {
			MessageID   string `gorm:"column:message_id"`
			MessageTime int64  `gorm:"column:message_time"`
		}
		err = tx.Table("messages AS m").
			Where("m.account_id = ? AND m.group_id = ? AND m.is_deleted = 0", a, g).
			Order("COALESCE(m.message_time, 0) DESC, " + models.MessageIDOrder + " DESC, m.message_id DESC").
			Select("m.message_id, COALESCE(m.message_time, 0) AS message_time").
			Limit(1).
			Take(&latest).Error
		if err != nil && !isNotFound(err) {
			return err
		}
		if err == nil {
			advanced, err = upsertGroupReadPosition(tx, models.GroupReadPosition{
				OwnerUserID: ownerCheck.OwnerUserID,
				AccountID:   a,
				GroupID:     g,
				MessageID:   latest.MessageID,
				MessageTime: latest.MessageTime,
			})
			if err != nil {
				return err
			}
		}
		state, err = readStateGorm(ctx, tx, r.owner, a, g, s.loadMessageFilterConfig(ctx, r.owner))
		if isNotFound(err) {
			return apiError{404, "GROUP_NOT_FOUND", "Group not found"}
		}
		return err
	})
	if err == nil && advanced {
		source := "read-position"
		s.emit(realtime.Event{Type: realtime.GroupUpdated, AccountID: a, GroupID: g, Source: &source})
	}
	return state, err
}

var activeHistoryStatuses = []any{"queued", "running", "paused", "canceling"}

func (s *Server) controlHistory(r *request) (any, error) {
	ctx := r.Context()
	var id int64
	action := r.URL.Path[strings.LastIndexByte(r.URL.Path, '/')+1:]
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		now, err := dbNowEpoch(ctx, tx)
		if err != nil {
			return err
		}
		if raw := r.PathValue("id"); raw != "" {
			id, err = strconv.ParseInt(raw, 10, 32)
			if err != nil || id < 1 {
				return apiError{404, "HISTORY_JOB_NOT_FOUND", "History job not found"}
			}
			var current models.HistoryJob
			err = tx.Clauses(clause.Locking{Strength: "UPDATE", Table: clause.Table{Name: "j"}}).
				Table("history_jobs AS j").
				Joins("JOIN accounts AS a ON a.account_id = j.account_id").
				Where("j.id = ? AND a.owner_user_id = ?", id, r.owner).
				Select("j.*").
				Take(&current).Error
			if isNotFound(err) {
				return apiError{404, "HISTORY_JOB_NOT_FOUND", "History job not found"}
			}
			if err != nil {
				return err
			}
			status := current.Status
			updates := map[string]any{"updated_at": now}
			switch action {
			case "pause":
				if status != "queued" && status != "running" {
					return apiError{409, "HISTORY_JOB_NOT_PAUSABLE", "Cannot pause a " + status + " job"}
				}
				updates["status"] = "paused"
				updates["paused_at"] = now
				updates["lease_owner"] = nil
				updates["lease_expires_at"] = nil
			case "resume":
				if status != "paused" {
					return apiError{409, "HISTORY_JOB_NOT_RESUMABLE", "Cannot resume a " + status + " job"}
				}
				updates["status"] = "queued"
				updates["started_at"] = gorm.Expr("CASE WHEN started_at IS NOT NULL AND paused_at IS NOT NULL THEN started_at + GREATEST(0, ? - paused_at) ELSE started_at END", now)
				updates["paused_at"] = nil
				updates["next_run_at"] = now
				updates["lease_owner"] = nil
				updates["lease_expires_at"] = nil
			case "cancel":
				if status != "queued" && status != "running" && status != "paused" && status != "canceling" {
					return nil
				}
				updates["status"] = gorm.Expr("CASE WHEN status IN ('queued', 'paused') OR lease_owner IS NULL THEN 'canceled' WHEN status = 'running' THEN 'canceling' ELSE status END")
				updates["completion_reason"] = gorm.Expr("CASE WHEN status IN ('queued', 'paused') OR lease_owner IS NULL THEN 'operator' ELSE completion_reason END")
				updates["finished_at"] = gorm.Expr("CASE WHEN status IN ('queued', 'paused') OR lease_owner IS NULL THEN ? ELSE finished_at END", now)
				updates["paused_at"] = gorm.Expr("CASE WHEN status = 'paused' THEN NULL ELSE paused_at END")
			case "retry":
				if status != "failed" {
					return apiError{409, "HISTORY_JOB_NOT_RETRYABLE", "Cannot retry a " + status + " job"}
				}
				var existing int64
				eq := tx.Model(&models.HistoryJob{}).Where(clause.IN{Column: "status", Values: activeHistoryStatuses})
				if current.JobKind == "catchup" && current.SessionID != nil {
					eq = eq.Where("session_id = ?", *current.SessionID)
				} else {
					eq = eq.Where("account_id = ? AND group_id = ? AND job_kind = ?", current.AccountID, current.GroupID, current.JobKind)
				}
				err = eq.Select("id").Order("created_at DESC, id DESC").Limit(1).Take(&existing).Error
				if err == nil {
					return apiError{409, "HISTORY_JOB_ALREADY_ACTIVE", "An active replacement job already exists: " + strconv.FormatInt(existing, 10)}
				}
				if !isNotFound(err) {
					return err
				}
				retryID := current.ID
				zero := 0
				durPtr := current.DurationSeconds
				if durPtr == nil {
					durPtr = &zero
				}
				clone := models.HistoryJob{
					AccountID:       current.AccountID,
					GroupID:         current.GroupID,
					Status:          "queued",
					JobKind:         current.JobKind,
					RequestCount:    current.RequestCount,
					RequestedPages:  current.RequestedPages,
					IntervalSeconds: current.IntervalSeconds,
					DurationSeconds: durPtr,
					FetchedCount:    current.FetchedCount,
					SavedCount:      current.SavedCount,
					Exhausted:       0,
					CursorMID:       current.CursorMID,
					TargetMID:       current.TargetMID,
					SessionID:       current.SessionID,
					PayloadJSON:     current.PayloadJSON,
					NextRunAt:       now,
					Attempts:        0,
					PagesDone:       current.PagesDone,
					RetryOfJobID:    &retryID,
					CreatedAt:       now,
					UpdatedAt:       now,
				}
				res := tx.Select(
					"account_id", "group_id", "status", "job_kind",
					"request_count", "requested_pages", "interval_seconds", "duration_seconds",
					"fetched_count", "saved_count", "exhausted", "cursor_mid", "target_mid",
					"session_id", "payload_json", "next_run_at", "attempts", "pages_done",
					"retry_of_job_id", "created_at", "updated_at",
				).Clauses(clause.OnConflict{DoNothing: true}).Create(&clone)
				if res.Error != nil {
					return res.Error
				}
				if res.RowsAffected == 0 {
					return apiError{409, "HISTORY_JOB_RETRY_CONFLICT", "A replacement job was created concurrently"}
				}
				id = clone.ID
				return nil
			}
			return tx.Model(&models.HistoryJob{}).Where("id = ?", id).Updates(updates).Error
		}
		a, g := txt(r.body["accountId"]), txt(r.body["groupId"])
		kind, count, pages, interval, duration := "manual", bodyInteger(r.body["count"], 20), bodyInteger(r.body["pages"], 1), 6, 0
		var payloadBytes []byte
		if action == "backfill" {
			kind, pages, interval, duration = "backfill", 0, bodyInteger(r.body["intervalSeconds"], 6), bodyInteger(r.body["durationMinutes"], 0)*60
		}
		if action == "profile-sync" {
			a, g, kind, count, pages, interval = r.PathValue("accountId"), r.PathValue("groupId"), "profile-sync", 0, 1, 86400
			payloadBytes = []byte(`{"intervalSeconds":86400}`)
		}
		var owned string
		err = tx.Clauses(clause.Locking{Strength: "UPDATE", Table: clause.Table{Name: "g"}}).
			Table("groups AS g").
			Joins("JOIN accounts AS a ON a.account_id = g.account_id").
			Where("a.owner_user_id = ? AND g.account_id = ? AND g.group_id = ?", r.owner, a, g).
			Select("g.group_id").
			Take(&owned).Error
		if isNotFound(err) {
			return apiError{404, "GROUP_NOT_FOUND", "Group not found"}
		}
		if err != nil {
			return err
		}
		err = tx.Model(&models.HistoryJob{}).
			Where(clause.Eq{Column: "account_id", Value: a}).
			Where(clause.Eq{Column: "group_id", Value: g}).
			Where(clause.Eq{Column: "job_kind", Value: kind}).
			Where(clause.IN{Column: "status", Values: activeHistoryStatuses}).
			Select("id").
			Order("created_at DESC, id DESC").
			Limit(1).
			Take(&id).Error
		if err == nil {
			if kind == "profile-sync" {
				return tx.Model(&models.HistoryJob{}).
					Where("id = ? AND status IN ('queued', 'paused')", id).
					Updates(map[string]any{
						"status":      "queued",
						"started_at":  gorm.Expr("CASE WHEN status = 'paused' AND started_at IS NOT NULL AND paused_at IS NOT NULL THEN started_at + GREATEST(0, ? - paused_at) ELSE started_at END", now),
						"paused_at":   nil,
						"next_run_at": now,
						"updated_at":  now,
					}).Error
			}
			return nil
		}
		if !isNotFound(err) {
			return err
		}
		var cursorPtr *string
		if kind != "profile-sync" {
			cVal := "0"
			var sessOldest string
			sErr := tx.Model(&models.CrawlSession{}).
				Where("account_id = ? AND group_id = ? AND session_newest <> '0' AND session_oldest <> '0'", a, g).
				Select("session_oldest").
				Order(models.MessageIDOrderFor("session_oldest") + ", id").
				Limit(1).
				Take(&sessOldest).Error
			if sErr == nil && sessOldest != "" {
				cVal = sessOldest
			} else if sErr != nil && !isNotFound(sErr) {
				return sErr
			}
			cursorPtr = &cVal
		}
		nextRun := now
		if kind == "profile-sync" {
			nextRun = 0
		}
		dur := 0
		if duration > 0 {
			dur = duration
		}
		durPtr := &dur
		job := models.HistoryJob{
			AccountID:       a,
			GroupID:         g,
			Status:          "queued",
			JobKind:         kind,
			RequestCount:    count,
			RequestedPages:  pages,
			IntervalSeconds: interval,
			DurationSeconds: durPtr,
			CursorMID:       cursorPtr,
			PayloadJSON:     json.RawMessage(payloadBytes),
			NextRunAt:       nextRun,
			CreatedAt:       now,
			UpdatedAt:       now,
		}
		res := tx.Select(
			"account_id", "group_id", "status", "job_kind",
			"request_count", "requested_pages", "interval_seconds", "duration_seconds",
			"cursor_mid", "payload_json", "next_run_at", "created_at", "updated_at",
		).Clauses(clause.OnConflict{DoNothing: true}).Create(&job)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return tx.Model(&models.HistoryJob{}).
				Where(clause.Eq{Column: "account_id", Value: a}).
				Where(clause.Eq{Column: "group_id", Value: g}).
				Where(clause.Eq{Column: "job_kind", Value: kind}).
				Where(clause.IN{Column: "status", Values: activeHistoryStatuses}).
				Select("id").
				Order("created_at DESC, id DESC").
				Limit(1).
				Take(&id).Error
		}
		id = job.ID
		return nil
	})
	if err != nil {
		return nil, err
	}
	r.SetPathValue("id", strconv.FormatInt(id, 10))
	// Reuse the read projection without treating the POST collection path as a list.
	copy := *r.Request
	u := *r.URL
	if strings.HasPrefix(u.Path, "/api/v1/") {
		u.Path = "/api/v1/history-jobs/" + strconv.FormatInt(id, 10)
	} else {
		u.Path = "/api/ui/history/jobs/" + strconv.FormatInt(id, 10)
	}
	copy.URL = &u
	read := *r
	read.Request = &copy
	result, err := s.history(&read)
	if err == nil && !strings.HasPrefix(r.URL.Path, "/api/v1/") {
		result.(object)["ok"] = true
	}
	if err == nil {
		s.publishHistory(r, id)
	}
	return result, err
}

func bodyInteger(v any, fallback int) int {
	if n, ok := v.(float64); ok {
		return int(n)
	}
	return fallback
}
