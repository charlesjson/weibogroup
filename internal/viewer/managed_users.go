package viewer

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
)

func countByUserKey(db *gorm.DB, model any, keyCol string, ids []string, filter func(*gorm.DB) *gorm.DB) (map[string]int64, error) {
	out := make(map[string]int64, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	type countRow struct {
		Key   string `gorm:"column:k"`
		Total int64  `gorm:"column:total"`
	}
	q := db.Model(model).Select(keyCol+" AS k, COUNT(*) AS total").Where(keyCol+" IN ?", ids)
	if filter != nil {
		q = filter(q)
	}
	var rows []countRow
	if err := q.Group(keyCol).Scan(&rows).Error; err != nil {
		return nil, err
	}
	for _, r := range rows {
		out[r.Key] = r.Total
	}
	return out, nil
}

func (s *Server) manageUsers(r *request) (any, error) {
	ctx := r.Context()
	db := s.gdb(ctx)
	var adminCount int64
	if err := db.Model(&models.AppUser{}).Where("id = ? AND role = 'admin' AND status = 'active'", r.owner).Count(&adminCount).Error; err != nil {
		return nil, err
	}
	if adminCount == 0 {
		return nil, apiError{403, "ADMINISTRATOR_REQUIRED", "Administrator role is required"}
	}
	if r.routeMethod == "GET" {
		if strings.HasSuffix(r.URL.Path, "security-audit") {
			type eventRow struct {
				ID             int64   `gorm:"column:id"`
				ActorUserID    *string `gorm:"column:actor_user_id"`
				TargetUserID   *string `gorm:"column:target_user_id"`
				ActorUsername  *string `gorm:"column:actor_username"`
				TargetUsername *string `gorm:"column:target_username"`
				Action         string  `gorm:"column:action"`
				Outcome        string  `gorm:"column:outcome"`
				IPAddress      *string `gorm:"column:ip_address"`
				UserAgent      *string `gorm:"column:user_agent"`
				DetailJSON     []byte  `gorm:"column:detail_json"`
				CreatedAt      int64   `gorm:"column:created_at"`
			}
			var rows []eventRow
			err := db.Table("security_audit_events AS e").
				Joins("LEFT JOIN app_users AS a ON a.id = e.actor_user_id").
				Joins("LEFT JOIN app_users AS t ON t.id = e.target_user_id").
				Select("e.id, e.actor_user_id, e.target_user_id, a.username AS actor_username, t.username AS target_username, e.action, e.outcome, e.ip_address, e.user_agent, e.detail_json, e.created_at").
				Order("e.created_at DESC, e.id DESC").
				Limit(r.num("limit", 200)).
				Scan(&rows).Error
			if err != nil {
				return nil, err
			}
			events := make([]object, 0, len(rows))
			for _, e := range rows {
				detail := json.RawMessage("{}")
				if len(e.DetailJSON) > 0 {
					detail = json.RawMessage(e.DetailJSON)
				}
				events = append(events, object{
					"id":             e.ID,
					"actorUserId":    e.ActorUserID,
					"targetUserId":   e.TargetUserID,
					"actorUsername":  e.ActorUsername,
					"targetUsername": e.TargetUsername,
					"action":         e.Action,
					"outcome":        e.Outcome,
					"ipAddress":      e.IPAddress,
					"userAgent":      e.UserAgent,
					"detailJson":     detail,
					"createdAt":      e.CreatedAt,
				})
			}
			return object{"events": events}, nil
		}
		now := time.Now().Unix()
		var appUsers []models.AppUser
		if err := db.Order("created_at, id").Find(&appUsers).Error; err != nil {
			return nil, err
		}
		userIDs := make([]string, len(appUsers))
		for i, u := range appUsers {
			userIDs[i] = u.ID
		}
		accountCounts, err := countByUserKey(db, &models.Account{}, "owner_user_id", userIDs, nil)
		if err != nil {
			return nil, err
		}
		tokenCounts, err := countByUserKey(db, &models.APIToken{}, "owner_user_id", userIDs, nil)
		if err != nil {
			return nil, err
		}
		ruleCounts, err := countByUserKey(db, &models.MonitorRule{}, "owner_user_id", userIDs, nil)
		if err != nil {
			return nil, err
		}
		sessionCounts, err := countByUserKey(db, &models.UserSession{}, "user_id", userIDs, func(q *gorm.DB) *gorm.DB {
			return q.Where("revoked_at IS NULL AND expires_at > ?", now)
		})
		if err != nil {
			return nil, err
		}
		users := make([]object, 0, len(appUsers))
		for _, u := range appUsers {
			users = append(users, object{
				"id":                 u.ID,
				"username":           u.Username,
				"role":               u.Role,
				"status":             u.Status,
				"lastLoginAt":        u.LastLoginAt,
				"createdAt":          u.CreatedAt,
				"updatedAt":          u.UpdatedAt,
				"accountCount":       accountCounts[u.ID],
				"apiTokenCount":      tokenCounts[u.ID],
				"ruleCount":          ruleCounts[u.ID],
				"activeSessionCount": sessionCounts[u.ID],
			})
		}
		return object{"users": users}, nil
	}
	if r.Pattern == "POST /api/admin/application-users/batch-delete" {
		return s.batchDeleteManagedUsers(r)
	}
	id := r.PathValue("userId")
	create := id == ""
	del := r.routeMethod == "DELETE"
	reset := r.Pattern == "POST /api/admin/application-users/{userId}/reset-password"
	revoke := r.Pattern == "POST /api/admin/application-users/{userId}/revoke-sessions"
	if id == r.owner {
		return nil, apiError{409, "SELF_MANAGEMENT_FORBIDDEN", "Use the normal account controls instead of mutating the current administrator here"}
	}
	name, hasName := r.body["username"]
	if hasName && (create || r.routeMethod == "PATCH") {
		name = normalizeName(txt(name))
		if !usernamePattern.MatchString(txt(name)) {
			return nil, apiError{400, "INVALID_USERNAME", "Username format is invalid"}
		}
	}
	var hash string
	if create || reset {
		p := txt(r.body["password"])
		if !passwordValid(p) {
			return nil, apiError{400, "INVALID_PASSWORD", "Password length is invalid"}
		}
		var err error
		hash, err = passwordHash(p)
		if err != nil {
			return nil, err
		}
	}
	var result any
	var action string
	detail := object{}
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		if err := advisoryXactLockID(tx, 20260731); err != nil {
			return err
		}
		var actor models.AppUser
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Select("role").
			Where("id = ? AND status = 'active'", r.owner).
			Take(&actor).Error
		if isNotFound(err) || (err == nil && actor.Role != "admin") {
			return apiError{403, "ADMINISTRATOR_REQUIRED", "Active administrator role is required"}
		}
		if err != nil {
			return err
		}
		now := time.Now().Unix()
		if create {
			id = uuid.NewString()
			role := txt(r.body["role"])
			if role == "" {
				role = "user"
			}
			err = tx.Create(&models.AppUser{
				ID:           id,
				Username:     txt(name),
				PasswordHash: &hash,
				Role:         role,
				Status:       "active",
				CreatedAt:    now,
				UpdatedAt:    now,
			}).Error
			action = "user.create"
			detail = object{"username": name, "role": role}
		} else {
			var target models.AppUser
			err = tx.Clauses(clause.Locking{Strength: "UPDATE"}).
				Select("username, role, status").
				Where("id = ?", id).
				Take(&target).Error
			if isNotFound(err) {
				return apiError{404, "APPLICATION_USER_NOT_FOUND", "Application user not found"}
			}
			if err != nil {
				return err
			}
			if del {
				if target.Role == "admin" && target.Status == "active" {
					var others int64
					if err := tx.Model(&models.AppUser{}).
						Where("role = 'admin' AND status = 'active' AND id <> ?", id).
						Count(&others).Error; err != nil {
						return err
					}
					if others == 0 {
						return apiError{409, "LAST_ADMINISTRATOR_REQUIRED", "At least one active administrator must remain"}
					}
				}
				if err := deleteManagedUserResources(tx, id); err != nil {
					return err
				}
				action = "user.delete"
				detail = object{"deletedUserId": id, "username": target.Username, "role": target.Role}
			} else if reset {
				err = tx.Model(&models.AppUser{}).Where("id = ?", id).
					Updates(map[string]any{"password_hash": hash, "updated_at": now}).Error
				action = "user.password.reset"
			} else if revoke {
				action = "user.sessions.revoke"
			} else {
				if target.Role == "admin" && target.Status == "active" && (r.body["role"] == "user" || r.body["status"] == "disabled") {
					var others int64
					if err := tx.Model(&models.AppUser{}).
						Where("role = 'admin' AND status = 'active' AND id <> ?", id).
						Count(&others).Error; err != nil {
						return err
					}
					if others == 0 {
						return apiError{409, "LAST_ADMINISTRATOR_REQUIRED", "At least one active administrator must remain"}
					}
				}
				updates := map[string]any{"updated_at": now}
				if hasName {
					updates["username"] = txt(name)
				}
				if r.body["role"] != nil {
					updates["role"] = r.body["role"]
				}
				if r.body["status"] != nil {
					updates["status"] = r.body["status"]
				}
				err = tx.Model(&models.AppUser{}).Where("id = ?", id).Updates(updates).Error
				detail = r.body
				action = "user.update"
			}
		}
		if constraint(err, "") {
			return taken
		}
		if err != nil {
			return err
		}
		if !del && (reset || revoke || r.body["status"] == "disabled") {
			if err := tx.Model(&models.UserSession{}).
				Where("user_id = ? AND revoked_at IS NULL", id).
				Update("revoked_at", now).Error; err != nil {
				return err
			}
		}
		if del {
			result = object{"ok": true, "deletedUserId": id}
		} else {
			result = object{"ok": true}
			if !reset && !revoke {
				var u models.AppUser
				if err := tx.Where("id = ?", id).Take(&u).Error; err != nil {
					return err
				}
				result = object{"user": userObject(u)}
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	if create {
		r.status = 201
	}
	targetAuditID := id
	if del {
		targetAuditID = ""
	}
	s.event(r, r.owner, targetAuditID, action, "success", detail)
	return result, nil
}

func (s *Server) batchDeleteManagedUsers(r *request) (any, error) {
	rawIDs, ok := r.body["userIds"].([]any)
	if !ok {
		return nil, apiError{400, "INVALID_USER_IDS", "userIds must be a non-empty list"}
	}
	seen := make(map[string]bool, len(rawIDs))
	ids := make([]string, 0, len(rawIDs))
	for _, entry := range rawIDs {
		id := strings.TrimSpace(txt(entry))
		if id == "" || seen[id] {
			continue
		}
		if id == r.owner {
			return nil, apiError{409, "SELF_MANAGEMENT_FORBIDDEN", "Use the normal account controls instead of mutating the current administrator here"}
		}
		seen[id] = true
		ids = append(ids, id)
	}
	if len(ids) == 0 || len(ids) > 100 {
		return nil, apiError{400, "INVALID_USER_IDS", "Select between 1 and 100 users to delete"}
	}

	var deletedIDs []string
	var deletedNames []string
	err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		if err := advisoryXactLockID(tx, 20260731); err != nil {
			return err
		}
		var actor models.AppUser
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Select("role").
			Where("id = ? AND status = 'active'", r.owner).
			Take(&actor).Error
		if isNotFound(err) || (err == nil && actor.Role != "admin") {
			return apiError{403, "ADMINISTRATOR_REQUIRED", "Active administrator role is required"}
		}
		if err != nil {
			return err
		}

		var targets []models.AppUser
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Select("id, username, role, status").
			Where("id IN ?", ids).
			Find(&targets).Error; err != nil {
			return err
		}
		if len(targets) == 0 {
			return apiError{404, "APPLICATION_USER_NOT_FOUND", "Application user not found"}
		}

		deletingActiveAdmin := false
		foundIDs := make([]string, 0, len(targets))
		for _, target := range targets {
			foundIDs = append(foundIDs, target.ID)
			if target.Role == "admin" && target.Status == "active" {
				deletingActiveAdmin = true
			}
		}
		if deletingActiveAdmin {
			var others int64
			if err := tx.Model(&models.AppUser{}).
				Where("role = 'admin' AND status = 'active' AND id NOT IN ?", foundIDs).
				Count(&others).Error; err != nil {
				return err
			}
			if others == 0 {
				return apiError{409, "LAST_ADMINISTRATOR_REQUIRED", "At least one active administrator must remain"}
			}
		}

		for _, target := range targets {
			if err := deleteManagedUserResources(tx, target.ID); err != nil {
				return err
			}
			deletedIDs = append(deletedIDs, target.ID)
			deletedNames = append(deletedNames, target.Username)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	s.event(r, r.owner, "", "user.batch_delete", "success", object{
		"deletedUserIds": deletedIDs,
		"usernames":      deletedNames,
		"deletedCount":   len(deletedIDs),
	})
	return object{
		"ok":             true,
		"deletedUserIds": deletedIDs,
		"deletedCount":   len(deletedIDs),
	}, nil
}

// deleteManagedUserResources deletes a user and all owned records in FK-safe order.
func deleteManagedUserResources(tx *gorm.DB, userID string) error {
	var ownedAccounts []struct {
		AccountID string  `gorm:"column:account_id"`
		ConfigID  *string `gorm:"column:config_id"`
	}
	if err := tx.Model(&models.Account{}).
		Select("account_id, config_id").
		Where("owner_user_id = ?", userID).
		Find(&ownedAccounts).Error; err != nil {
		return err
	}
	accountIDs := make([]string, 0, len(ownedAccounts))
	leaseKeys := make([]string, 0, len(ownedAccounts)*2)
	for _, acc := range ownedAccounts {
		accountIDs = append(accountIDs, acc.AccountID)
		leaseKeys = append(leaseKeys, acc.AccountID)
		if acc.ConfigID != nil && *acc.ConfigID != "" {
			leaseKeys = append(leaseKeys, *acc.ConfigID)
		}
	}

	ownerScopedModels := []any{
		&models.PushJob{},
		&models.WhitelistGrant{},
		&models.MonitorRuleDestination{},
		&models.MonitorRule{},
		&models.PushTarget{},
		&models.NotificationChannel{},
		&models.TelegramBot{},
		&models.DiscordConfig{},
		&models.AIJobPublication{},
		&models.AIAnalysisJob{},
		&models.AISummarySchedule{},
		&models.AIPromptProfile{},
		&models.TelegramAIScope{},
		&models.APIToken{},
		&models.AuthCode{},
		&models.ActivityLog{},
		&models.AccountOnboardingSession{},
		&models.ViewerAccountPurge{},
		&models.ViewerSendReceipt{},
	}
	for _, m := range ownerScopedModels {
		if err := tx.Where("owner_user_id = ?", userID).Delete(m).Error; err != nil {
			return err
		}
	}
	for _, m := range []any{&models.SpecialFollowRead{}, &models.SpecialFollow{}, &models.MessageFilterSetting{}} {
		if tx.Migrator().HasTable(m) {
			if err := tx.Where(map[string]any{"owner_user_id": userID}).Delete(m).Error; err != nil {
				return err
			}
		}
	}

	if len(accountIDs) > 0 {
		if err := tx.Where("account_id IN ?", accountIDs).Delete(&models.DirectMessage{}).Error; err != nil {
			return err
		}
		if err := tx.Where("account_id IN ?", accountIDs).Delete(&models.DirectMessageThread{}).Error; err != nil {
			return err
		}
		if err := tx.Where("account_id IN ?", leaseKeys).Delete(&models.AccountLease{}).Error; err != nil {
			return err
		}
		if err := tx.Where("worker_key IN ?", leaseKeys).Delete(&models.WorkerHeartbeat{}).Error; err != nil {
			return err
		}
		if err := tx.Where("owner_user_id = ?", userID).Delete(&models.Account{}).Error; err != nil {
			return err
		}
	}

	if err := tx.Where("user_id = ?", userID).Delete(&models.UserSession{}).Error; err != nil {
		return err
	}
	return tx.Where("id = ?", userID).Delete(&models.AppUser{}).Error
}
