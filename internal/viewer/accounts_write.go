package viewer

import (
	"context"
	"math"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
)

var accountMissing = apiError{404, "ACCOUNT_NOT_FOUND", "Account not found"}
var alreadyOwned = apiError{409, "ACCOUNT_ALREADY_OWNED", "This Weibo account already belongs to another user"}

func managedAccountObject(a models.Account) object {
	return object{
		"accountId":         a.AccountID,
		"ownerUserId":       a.OwnerUserID,
		"configId":          a.ConfigID,
		"label":             a.Label,
		"profileDir":        a.ProfileDir,
		"uid":               a.UID,
		"screenName":        a.ScreenName,
		"avatarUrl":         a.AvatarURL,
		"enabled":           a.Enabled,
		"archivedAt":        a.ArchivedAt,
		"sessionGeneration": a.SessionGeneration,
		"cookiesJson":       a.CookiesJSON,
	}
}

func orderedIDs(v any) []string {
	list, _ := v.([]any)
	unique := []string{}
	seen := map[string]bool{}
	for _, x := range list {
		id := jsvalue.Trim(txt(x))
		if id != "" && !seen[id] {
			unique = append(unique, id)
			seen[id] = true
		}
	}
	return unique
}

func (s *Server) manageAccounts(r *request) (any, error) {
	id := r.PathValue("accountId")
	ctx := r.Context()
	db := s.gdb(ctx)
	if r.routeMethod == "GET" {
		type managedListRow struct {
			PurgeConfirmation *string `gorm:"column:purge_confirmation"`
			AccountID         string  `gorm:"column:account_id"`
			ConfigID          *string `gorm:"column:config_id"`
			Label             *string `gorm:"column:label"`
			ProfileDir        string  `gorm:"column:profile_dir"`
			UID               *string `gorm:"column:uid"`
			ScreenName        *string `gorm:"column:screen_name"`
			AvatarURL         *string `gorm:"column:avatar_url"`
			Enabled           bool    `gorm:"column:enabled"`
			ArchivedAt        *int64  `gorm:"column:archived_at"`
			DisplayOrder      *int    `gorm:"column:display_order"`
			SessionStatus     string  `gorm:"column:session_status"`
		}
		q := db.Table("accounts AS a").
			Joins("LEFT JOIN viewer_account_instances AS i ON i.account_id = a.account_id").
			Where("a.owner_user_id = ?", r.owner)
		switch r.q.Get("state") {
		case "active":
			q = q.Where("a.archived_at IS NULL")
		case "archived":
			q = q.Where("a.archived_at IS NOT NULL")
		}
		var scanned []managedListRow
		err := q.Select(`CASE WHEN a.archived_at IS NOT NULL THEN i.instance_id END AS purge_confirmation,
			a.account_id, a.config_id, a.label, a.profile_dir, a.uid, a.screen_name, a.avatar_url,
			a.enabled <> 0 AS enabled, a.archived_at, a.display_order, a.session_status`).
			Order("a.display_order NULLS LAST, a.account_id").
			Scan(&scanned).Error
		if err != nil {
			return nil, err
		}
		groupCountMap := make(map[string]int64, len(scanned))
		msgCountMap := make(map[string]int64, len(scanned))
		if len(scanned) > 0 {
			accountIDs := make([]string, len(scanned))
			for i, a := range scanned {
				accountIDs[i] = a.AccountID
			}
			var groupCounts []struct {
				AccountID string `gorm:"column:account_id"`
				Total     int64  `gorm:"column:total"`
			}
			if err := db.Model(&models.Group{}).
				Select("account_id, COUNT(*) AS total").
				Where("account_id IN ?", accountIDs).
				Group("account_id").
				Scan(&groupCounts).Error; err != nil {
				return nil, err
			}
			for _, gc := range groupCounts {
				groupCountMap[gc.AccountID] = gc.Total
			}
			var msgCounts []struct {
				AccountID string `gorm:"column:account_id"`
				Total     int64  `gorm:"column:total"`
			}
			if err := db.Table("group_message_counts").
				Select("account_id, COALESCE(SUM(message_count), 0) AS total").
				Where("account_id IN ?", accountIDs).
				Group("account_id").
				Scan(&msgCounts).Error; err != nil {
				return nil, err
			}
			for _, mc := range msgCounts {
				msgCountMap[mc.AccountID] = mc.Total
			}
		}
		rows := make([]object, 0, len(scanned))
		for _, a := range scanned {
			item := object{
				"accountId":     a.AccountID,
				"configId":      a.ConfigID,
				"label":         a.Label,
				"profileDir":    a.ProfileDir,
				"uid":           a.UID,
				"screenName":    a.ScreenName,
				"avatarUrl":     a.AvatarURL,
				"enabled":       a.Enabled,
				"archivedAt":    a.ArchivedAt,
				"displayOrder":  a.DisplayOrder,
				"sessionStatus": a.SessionStatus,
				"groupCount":    groupCountMap[a.AccountID],
				"messageCount":  msgCountMap[a.AccountID],
			}
			if a.PurgeConfirmation != nil {
				item["purgeConfirmation"] = *a.PurgeConfirmation
			}
			rows = append(rows, item)
		}
		return object{"accounts": rows}, nil
	}
	if r.routeMethod == "DELETE" {
		if result, err := s.previousPurge(r, id); result != nil || err != nil {
			return result, err
		}
		return s.purge(r, id)
	}
	// Reconcile before taking transaction locks. Recheck under the row/path
	// lock below in case a competing purge staged its profile in the meantime.
	if id != "" || r.routeMethod == "POST" {
		key := id
		if key == "" {
			key = txt(r.body["accountId"])
		}
		if err := s.reconcileAccount(ctx, r.owner, key, txt(r.body["profileDir"])); err != nil {
			return nil, err
		}
	}
	var result any = object{"ok": true}
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		now := time.Now().Unix()
		if r.Pattern == "PATCH /api/admin/accounts/order" {
			ids := orderedIDs(r.body["accountIds"])
			var current []string
			if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
				Model(&models.Account{}).
				Where("owner_user_id = ? AND archived_at IS NULL", r.owner).
				Order("account_id").
				Pluck("account_id", &current).Error; err != nil {
				return err
			}
			found := map[string]bool{}
			for _, k := range current {
				found[k] = true
			}
			if len(ids) == 0 || len(current) != len(ids) {
				return apiError{409, "ACCOUNT_ORDER_STALE", "The account list changed; reload it before saving a new order"}
			}
			for _, k := range ids {
				if !found[k] {
					return apiError{409, "ACCOUNT_ORDER_STALE", "The account list changed; reload it before saving a new order"}
				}
			}
			for idx, accountID := range ids {
				if err := tx.Model(&models.Account{}).
					Where("owner_user_id = ? AND account_id = ?", r.owner, accountID).
					Update("display_order", idx).Error; err != nil {
					return err
				}
			}
			return nil
		}
		if id == "" {
			id = txt(r.body["accountId"])
			label := txt(r.body["label"])
			if label == "" {
				label = id
			}
			// The collector locks the verified UID before it claims this lease.
			if err := advisoryXactLock(tx, "weibogroup:weibo-uid:"+id); err != nil {
				return err
			}
			var existing models.Account
			err := tx.Where("account_id = ? OR uid = ?", id, id).
				Clauses(clause.OrderBy{Expression: clause.Expr{SQL: "(account_id = ?) DESC", Vars: []any{id}}}).
				Limit(1).
				Take(&existing).Error
			if err == nil {
				if existing.AccountID == id && existing.OwnerUserID == r.owner && existing.ArchivedAt != nil {
					return apiError{409, "ACCOUNT_ARCHIVED", "Restore the archived account instead of creating another account with the same ID"}
				}
				if existing.AccountID != id {
					return apiError{409, "ACCOUNT_ALREADY_OWNED", "This Weibo identity is already bound"}
				}
				return alreadyOwned
			}
			if !isNotFound(err) {
				return err
			}
			lease := "viewer-create:" + uuid.NewString()
			if err := acquireMutationGorm(ctx, tx, id, lease); err != nil {
				return err
			}
			path, err := s.checkProfileGorm(ctx, tx, txt(r.body["profileDir"]), id, r.owner)
			if err != nil {
				return err
			}
			if err := s.cleanStaged(path); err != nil {
				return err
			}
			enabled := 1
			if r.body["enabled"] == false {
				enabled = 0
			}
			if err := tx.Select("AccountID", "OwnerUserID", "ProfileDir", "Label", "Enabled", "UpdatedAt").Create(&models.Account{
				AccountID:   id,
				OwnerUserID: r.owner,
				ProfileDir:  path,
				Label:       &label,
				Enabled:     enabled,
				UpdatedAt:   now,
			}).Error; err != nil {
				return err
			}
			if err := tx.Where("account_id = ? AND owner = ?", id, lease).Delete(&models.AccountLease{}).Error; err != nil {
				return err
			}
		} else {
			var acct models.Account
			err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
				Where("account_id = ? AND owner_user_id = ?", id, r.owner).
				Take(&acct).Error
			if isNotFound(err) {
				if r.PathValue("groupId") != "" {
					return apiError{404, "GROUP_NOT_FOUND", "Group not found"}
				}
				if r.Pattern == "POST /api/admin/accounts/{accountId}/restore" {
					return apiError{404, "ACCOUNT_NOT_FOUND", "Archived account not found"}
				}
				return accountMissing
			}
			if err != nil {
				return err
			}
			if err := s.guardPendingGorm(ctx, tx, r.owner, id, acct.ProfileDir, ""); err != nil {
				return err
			}
			switch {
			case r.PathValue("groupId") != "":
				return s.trackGorm(r, tx, id, r.PathValue("groupId"))
			case r.Pattern == "PATCH /api/admin/accounts/{accountId}/groups/order":
				for idx, gid := range orderedIDs(r.body["groupIds"]) {
					if err := tx.Model(&models.Group{}).
						Where("account_id = ? AND group_id = ?", id, gid).
						Updates(map[string]any{"display_order": idx, "updated_at": now}).Error; err != nil {
						return err
					}
				}
				return nil
			case r.Pattern == "POST /api/admin/accounts/{accountId}/archive":
				if err := tx.Model(&models.Account{}).
					Where("account_id = ?", id).
					Updates(map[string]any{
						"enabled":     0,
						"archived_at": gorm.Expr("COALESCE(archived_at, ?)", now),
						"updated_at":  now,
					}).Error; err != nil {
					return err
				}
				if err := tx.Model(&models.HistoryJob{}).
					Where("account_id = ? AND status IN ('queued', 'running', 'paused', 'canceling')", id).
					Updates(map[string]any{
						"status":            "canceled",
						"completion_reason": "operator",
						"finished_at":       now,
						"paused_at":         nil,
						"lease_owner":       nil,
						"lease_expires_at":  nil,
						"updated_at":        now,
					}).Error; err != nil {
					return err
				}
				return tx.Model(&models.CrawlCommand{}).
					Where("account_id = ? AND status IN ('pending', 'running')", id).
					Updates(map[string]any{
						"status":     "expired",
						"error":      "account archived",
						"updated_at": now,
					}).Error
			case r.Pattern == "POST /api/admin/accounts/{accountId}/restore":
				if acct.ArchivedAt == nil {
					return apiError{404, "ACCOUNT_NOT_FOUND", "Archived account not found"}
				}
				return tx.Model(&models.Account{}).
					Where("account_id = ?", id).
					Updates(map[string]any{"enabled": 0, "archived_at": nil, "updated_at": now}).Error
			}
			if acct.ArchivedAt != nil {
				return apiError{409, "ACCOUNT_ARCHIVED", "Restore the account before editing it"}
			}
			updates := map[string]any{
				"updated_at": now,
			}
			if rawLabel, ok := r.body["label"]; ok {
				updates["label"] = opt(jsvalue.Trim(txt(rawLabel)))
			}
			if raw, ok := r.body["profileDir"]; ok {
				path, err := s.checkProfileGorm(ctx, tx, txt(raw), id, r.owner)
				if err != nil {
					return err
				}
				updates["profile_dir"] = path
			}
			if en, ok := r.body["enabled"]; ok && en != nil {
				enVal := 0
				if en == true {
					enVal = 1
				}
				updates["enabled"] = enVal
			}
			if err := tx.Model(&models.Account{}).Where("account_id = ?", id).Updates(updates).Error; err != nil {
				return err
			}
		}
		var saved models.Account
		if err := tx.Where("account_id = ? AND owner_user_id = ?", id, r.owner).Take(&saved).Error; err != nil {
			return err
		}
		result = object{"ok": true, "account": managedAccountObject(saved)}
		return nil
	})
	if constraint(err, "uq_accounts_profile_dir") {
		return nil, apiError{409, "PROFILE_PATH_CONFLICT", "profileDir is already assigned to another account"}
	}
	return result, err
}

func acquireMutationGorm(ctx context.Context, tx *gorm.DB, key, owner string) error {
	now := time.Now().Unix()
	lease := models.AccountLease{
		AccountID:  key,
		Owner:      owner,
		ExpiresAt:  now + 300,
		AcquiredAt: now,
		UpdatedAt:  now,
	}
	res := tx.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "account_id"}},
		DoUpdates: clause.Assignments(map[string]any{
			"owner":       gorm.Expr("excluded.owner"),
			"expires_at":  gorm.Expr("excluded.expires_at"),
			"acquired_at": gorm.Expr("excluded.acquired_at"),
			"updated_at":  gorm.Expr("excluded.updated_at"),
		}),
		Where: clause.Where{Exprs: []clause.Expression{
			clause.Expr{SQL: "account_leases.expires_at <= ? OR account_leases.expires_at > ?", Vars: []any{now, now + 3000}},
		}},
	}).Create(&lease)
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return apiError{409, "ACCOUNT_BUSY", "This Weibo account is currently being added by another operation"}
	}
	return nil
}

func (s *Server) checkProfileGorm(ctx context.Context, tx *gorm.DB, value, id, owner string) (string, error) {
	root, err := filepath.Abs(s.cfg.ProfilesRootDir)
	if err != nil {
		return "", err
	}
	path, err := filepath.Abs(value)
	if err != nil {
		return "", err
	}
	if filepath.Dir(path) != root || path == root {
		return "", apiError{409, "PROFILE_PATH_OUTSIDE_ROOT", "profileDir must be a direct child of profilesRootDir"}
	}
	if err := advisoryXactLock(tx, "weibogroup:profile:"+path); err != nil {
		return "", err
	}
	var staged int64
	if err := tx.WithContext(ctx).Model(&models.ViewerAccountPurge{}).
		Where("NOT settled AND stamp > 0 AND profile_dir || '.deleting-' || stamp::text || '-' || operation_id::text = ?", path).
		Count(&staged).Error; err != nil {
		return "", err
	}
	if staged > 0 {
		return "", apiError{409, "PROFILE_PATH_CONFLICT", "Profile is staged for an account operation"}
	}
	if err := s.guardPendingGorm(ctx, tx, owner, id, path, ""); err != nil {
		return "", err
	}
	var others []string
	if err := tx.WithContext(ctx).Model(&models.Account{}).Where("account_id <> ?", id).Pluck("profile_dir", &others).Error; err != nil {
		return "", err
	}
	for _, other := range others {
		other, err = filepath.Abs(other)
		if err != nil {
			return "", err
		}
		if path == other || strings.HasPrefix(path, other+string(filepath.Separator)) || strings.HasPrefix(other, path+string(filepath.Separator)) || strings.HasPrefix(path, other+".deleting-") || strings.HasPrefix(other, path+".deleting-") {
			return "", apiError{409, "PROFILE_PATH_CONFLICT", "profileDir overlaps another Weibo account profile"}
		}
	}
	return path, nil
}

func (s *Server) trackGorm(r *request, tx *gorm.DB, id, g string) error {
	ctx := r.Context()
	now := time.Now().Unix()
	tracked := 0
	if r.body["tracked"] == true {
		tracked = 1
	}
	res := tx.WithContext(ctx).Model(&models.Group{}).
		Where("account_id = ? AND group_id = ?", id, g).
		Updates(map[string]any{"tracked": tracked, "updated_at": now})
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return apiError{404, "GROUP_NOT_FOUND", "Group not found"}
	}
	if tracked == 0 {
		return nil
	}
	if pages := int(math.Floor(s.cfg.HistoryScrollPages)); s.cfg.HistoryScrollPages > 0 {
		pages = max(1, min(10000, pages))
		var existing int64
		if err := tx.WithContext(ctx).Model(&models.HistoryJob{}).
			Where("account_id = ? AND group_id = ? AND job_kind = 'initial-backfill' AND status IN ('succeeded', 'running', 'paused', 'queued', 'canceling')", id, g).
			Count(&existing).Error; err != nil {
			return err
		}
		if existing == 0 {
			cursorVal := "0"
			var sessOldest string
			sErr := tx.WithContext(ctx).Model(&models.CrawlSession{}).
				Where("account_id = ? AND group_id = ? AND session_newest <> '0' AND session_oldest <> '0'", id, g).
				Select("session_oldest").
				Order(models.MessageIDOrderFor("session_oldest") + ", id").
				Limit(1).
				Take(&sessOldest).Error
			if sErr == nil && sessOldest != "" {
				cursorVal = sessOldest
			} else if sErr != nil && !isNotFound(sErr) {
				return sErr
			}
			zero := 0
			job := models.HistoryJob{
				AccountID:       id,
				GroupID:         g,
				Status:          "queued",
				JobKind:         "initial-backfill",
				RequestCount:    s.cfg.QueryCount,
				RequestedPages:  pages,
				IntervalSeconds: 6,
				DurationSeconds: &zero,
				CursorMID:       &cursorVal,
				PayloadJSON:     jsonBytes(object{"pageBudget": pages}),
				CreatedAt:       now,
				UpdatedAt:       now,
			}
			if err := tx.WithContext(ctx).
				Select("account_id", "group_id", "status", "job_kind", "request_count", "requested_pages", "interval_seconds", "duration_seconds", "cursor_mid", "payload_json", "created_at", "updated_at").
				Clauses(clause.OnConflict{DoNothing: true}).
				Create(&job).Error; err != nil {
				return err
			}
		}
	}
	zero := 0
	syncJob := models.HistoryJob{
		AccountID:       id,
		GroupID:         g,
		Status:          "queued",
		JobKind:         "profile-sync",
		RequestCount:    0,
		RequestedPages:  1,
		IntervalSeconds: 86400,
		DurationSeconds: &zero,
		PayloadJSON:     []byte(`{"intervalSeconds":86400}`),
		NextRunAt:       now,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	return tx.WithContext(ctx).
		Select("account_id", "group_id", "status", "job_kind", "request_count", "requested_pages", "interval_seconds", "duration_seconds", "payload_json", "next_run_at", "created_at", "updated_at").
		Clauses(clause.OnConflict{DoNothing: true}).
		Create(&syncJob).Error
}
