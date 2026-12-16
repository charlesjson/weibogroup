package viewer

import (
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
)

func (s *Server) registerMessageManagement() {
	s.route("message-management", "DELETE", "/api/admin/accounts/{accountId}/messages", s.manageMessages)
	s.route("message-management", "GET", "/api/admin/messages/trash", s.manageMessages)
	s.route("message-management", "POST", "/api/admin/messages/trash/restore", s.manageMessages)
	s.route("message-management", "POST", "/api/admin/messages/trash/purge", s.manageMessages)
	s.route("message-management", "GET", "/api/admin/message-filters", s.getMessageFilters)
	s.route("message-management", "PATCH", "/api/admin/message-filters", s.updateMessageFilters)
	s.route("message-management", "GET", "/api/admin/special-follows", s.listSpecialFollows)
	s.route("message-management", "POST", "/api/admin/special-follows", s.createSpecialFollow)
	s.route("message-management", "PATCH", "/api/admin/special-follows/{uid}", s.updateSpecialFollow)
	s.route("message-management", "DELETE", "/api/admin/special-follows/{uid}", s.deleteSpecialFollow)
	s.route("history-control", "GET", "/api/admin/history-jobs", s.adminHistory)
}

func (s *Server) manageMessages(r *request) (any, error) {
	ctx := r.Context()
	db := s.gdb(ctx)
	account, group := r.q.Get("accountId"), r.q.Get("groupId")
	if r.Method == "DELETE" {
		now := time.Now().Unix()
		q := db.Model(&models.Message{}).
			Where("account_id = ? AND is_deleted = 0 AND EXISTS (?)", r.PathValue("accountId"), ownerAccountExistsSubq(db, r.owner, "messages.account_id"))
		if group != "" {
			q = q.Where("group_id = ?", group)
		}
		res := q.Updates(map[string]any{
			"is_deleted": 1,
			"deleted_at": gorm.Expr("COALESCE(deleted_at, ?)", now),
			"updated_at": now,
		})
		return object{"ok": true, "deleted": res.RowsAffected}, res.Error
	}

	var tuples [][]any
	if r.Method == "POST" {
		keys, _ := r.body["keys"].([]any)
		account, group = txt(r.body["accountId"]), txt(r.body["groupId"])
		if len(keys) > 0 {
			if r.body["accountId"] != nil || r.body["groupId"] != nil {
				return nil, apiError{400, "AMBIGUOUS_TRASH_TARGET", "provide keys or an account scope, not both"}
			}
			tuples = make([][]any, 0, len(keys))
			for _, v := range keys {
				k := key(obj(v))
				tuples = append(tuples, []any{k.Account, k.Group, k.ID})
			}
		} else {
			if err := scope(account, group); err != nil {
				return nil, err
			}
			if account == "" {
				return nil, apiError{400, "TRASH_TARGET_REQUIRED", "keys or accountId is required"}
			}
		}
	}
	if err := scope(account, group); err != nil {
		return nil, err
	}

	applyScope := func(q *gorm.DB, prefix string) *gorm.DB {
		accountCol := prefix + "account_id"
		if prefix == "" {
			accountCol = "messages.account_id"
		}
		q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: prefix + "is_deleted"}, Value: 1}).
			Where("EXISTS (?)", ownerAccountExistsSubq(q, r.owner, accountCol))
		if len(tuples) > 0 {
			q = q.Where("("+prefix+"account_id, "+prefix+"group_id, "+prefix+"message_id) IN ?", tuples)
		}
		if account != "" {
			q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: prefix + "account_id"}, Value: account})
		}
		if group != "" {
			q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: prefix + "group_id"}, Value: group})
		}
		return q
	}

	if r.Method == "GET" {
		var total int64
		if err := applyScope(db.Table("messages AS m"), "m.").Count(&total).Error; err != nil {
			return nil, err
		}
		type trashRow struct {
			MessageHydrateRow
			DeletedAt *int64 `gorm:"column:deleted_at"`
		}
		var scanned []trashRow
		err := applyScope(db.Table("messages AS m"), "m.").
			Joins("JOIN accounts AS a ON a.account_id = m.account_id").
			Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
			Joins("LEFT JOIN groups AS g ON g.account_id = m.account_id AND g.group_id = m.group_id").
			Select(`m.account_id, m.group_id, g.name AS group_name, m.message_id, m.message_time,
				m.sender_uid, COALESCE(NULLIF(m.sender_name, ''), NULLIF(u.screen_name, '')) AS sender_name,
				u.avatar_url AS sender_avatar_url, u.profile_url AS sender_profile_url, m.content,
				m.message_type, m.sub_type, m.media_type, m.recall_status,
				m.is_recalled = 1 AS is_recalled, m.is_system = 1 AS is_system,
				m.message_kind, m.raw_json, m.quote, 0::double precision AS _score, m.deleted_at`).
			Order("m.deleted_at DESC NULLS LAST, COALESCE(m.message_time, 0) DESC, " + models.MessageIDOrder + " DESC, m.message_id DESC, m.account_id DESC, m.group_id DESC").
			Limit(r.num("limit", 50)).
			Offset(r.num("offset", 0)).
			Scan(&scanned).Error
		if err != nil {
			return nil, err
		}
		rows := make([]object, 0, len(scanned))
		for _, item := range scanned {
			m := item.MessageHydrateRow.toObject()
			delete(m, "_score")
			delete(m, "_messageTypes")
			m["deletedAt"] = item.DeletedAt
			rows = append(rows, m)
		}
		r.includeDeleted = true
		if err = s.hydrate(r, rows, true); err != nil {
			return nil, err
		}
		return object{"messages": rows, "total": total}, nil
	}
	if strings.HasSuffix(r.URL.Path, "/restore") {
		now := time.Now().Unix()
		res := applyScope(db.Model(&models.Message{}), "").Updates(map[string]any{
			"is_deleted": 0,
			"deleted_at": nil,
			"updated_at": now,
		})
		return object{"ok": true, "restored": res.RowsAffected}, res.Error
	}

	var deleted, assets int64
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		type targetKey struct {
			AccountID string `gorm:"column:account_id"`
			GroupID   string `gorm:"column:group_id"`
			MessageID string `gorm:"column:message_id"`
		}
		var targets []targetKey
		if err := applyScope(tx.Clauses(clause.Locking{Strength: "UPDATE"}).Model(&models.Message{}), "").
			Select("account_id, group_id, message_id").
			Scan(&targets).Error; err != nil {
			return err
		}
		if len(targets) == 0 {
			return nil
		}
		const purgeBatchSize = 5000
		for start := 0; start < len(targets); start += purgeBatchSize {
			end := min(len(targets), start+purgeBatchSize)
			delTuples := make([][]any, 0, end-start)
			for _, t := range targets[start:end] {
				delTuples = append(delTuples, []any{t.AccountID, t.GroupID, t.MessageID})
			}
			resAssets := tx.Where("(account_id, group_id, message_id) IN ?", delTuples).Delete(&models.MessageAsset{})
			if resAssets.Error != nil {
				return resAssets.Error
			}
			assets += resAssets.RowsAffected
			resMsgs := tx.Where("(account_id, group_id, message_id) IN ?", delTuples).Delete(&models.Message{})
			if resMsgs.Error != nil {
				return resMsgs.Error
			}
			deleted += resMsgs.RowsAffected
		}
		return nil
	})
	return object{"ok": true, "deleted": object{"messages": deleted, "assets": assets}}, err
}

func (s *Server) adminHistory(r *request) (any, error) {
	ctx := r.Context()
	db := s.gdb(ctx)
	filter := func(q *gorm.DB) *gorm.DB {
		q = q.Table("history_jobs AS j").
			Joins("JOIN accounts AS a ON a.account_id = j.account_id").
			Where("a.owner_user_id = ?", r.owner)
		if a := r.q.Get("accountId"); a != "" {
			q = q.Where("j.account_id = ?", a)
		}
		if status := r.q.Get("status"); status != "" && status != "all" {
			q = q.Where("j.status = ?", status)
		}
		return q
	}
	var total int64
	if err := filter(db).Count(&total).Error; err != nil {
		return nil, err
	}
	now := time.Now().Unix()
	type adminJobRow struct {
		HistoryJobRow
		GroupName     *string `gorm:"column:group_name"`
		AccountLabel  string  `gorm:"column:account_label"`
		WorkerOnline  bool    `gorm:"column:worker_online"`
		RuntimeStatus string  `gorm:"column:runtime_status"`
	}
	var scanned []adminJobRow
	err := filter(db).
		Joins("LEFT JOIN groups AS g ON g.account_id = j.account_id AND g.group_id = j.group_id").
		Joins("LEFT JOIN worker_heartbeats AS h ON h.worker_key = COALESCE(NULLIF(a.config_id, ''), a.account_id)").
		Select(historyJobSelectCols+`, j.session_id, j.payload_json, j.error, j.lease_owner, j.lease_expires_at, j.claim_generation,
			g.name AS group_name, COALESCE(a.screen_name, a.label, j.account_id) AS account_label,
			COALESCE(? - h.last_beat_at <= 90, false) AS worker_online,
			CASE WHEN NOT COALESCE(? - h.last_beat_at <= 90, false) AND j.status IN ('running', 'canceling') THEN 'paused' ELSE j.status END AS runtime_status`, now, now).
		Order("j.created_at DESC, j.id DESC").
		Limit(r.num("limit", 50)).
		Offset(r.num("offset", 0)).
		Scan(&scanned).Error
	if err != nil {
		return nil, err
	}
	rows := make([]object, 0, len(scanned))
	for _, j := range scanned {
		item := historyJobObject(j.HistoryJobRow, false, true)
		if j.GroupName != nil {
			item["groupName"] = *j.GroupName
		}
		item["accountLabel"] = j.AccountLabel
		item["workerOnline"] = j.WorkerOnline
		item["runtimeStatus"] = j.RuntimeStatus
		rows = append(rows, item)
	}
	return object{"jobs": rows, "total": total}, nil
}
