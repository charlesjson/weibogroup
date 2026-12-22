package viewer

import (
	"context"
	"encoding/json"
	"errors"
	"log"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"weibogroup/internal/models"
	"weibogroup/internal/pgnotify"
)

var unsafeProfile = apiError{409, "PROFILE_PATH_OUTSIDE_ROOT", "The profile path is outside profilesRootDir; retry with deleteProfile=0 after cleaning it manually"}

func (s *Server) profileRoot(path string) (*os.Root, string, error) {
	base, err := filepath.Abs(s.cfg.ProfilesRootDir)
	if err != nil {
		return nil, "", err
	}
	path, err = filepath.Abs(path)
	if err != nil {
		return nil, "", err
	}
	rel, err := filepath.Rel(base, path)
	if err != nil || rel == "." || !filepath.IsLocal(rel) {
		return nil, "", unsafeProfile
	}
	root, err := os.OpenRoot(base)
	if errors.Is(err, os.ErrNotExist) {
		return nil, rel, nil
	}
	return root, rel, err
}

func staged(root *os.Root, path string) ([]string, error) {
	parent := filepath.Dir(path)
	dir, err := root.Open(parent)
	if errors.Is(err, os.ErrNotExist) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	defer dir.Close()
	names, err := dir.Readdirnames(-1)
	if err != nil {
		return nil, err
	}
	found := []string{}
	prefix := filepath.Base(path) + ".deleting-"
	for _, n := range names {
		suffix, ok := strings.CutPrefix(n, prefix)
		if !ok {
			continue
		}
		stamp, id, ok := strings.Cut(suffix, "-")
		if _, e := strconv.ParseInt(stamp, 10, 64); ok && e == nil && uuid.Validate(id) == nil {
			// Managed tombstones are reconciled only using their recorded PG XID.
			if _, err := root.Lstat(markerPrefix + id + ".json"); err == nil {
				continue
			} else if !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
			found = append(found, filepath.Join(parent, n))
		}
	}
	sort.Sort(sort.Reverse(sort.StringSlice(found)))
	return found, nil
}

func (s *Server) cleanStaged(path string) error {
	root, name, err := s.profileRoot(path)
	if err != nil || root == nil {
		return err
	}
	defer root.Close()
	files, err := staged(root, name)
	if err != nil {
		return err
	}
	for _, f := range files {
		if err = root.RemoveAll(f); err != nil {
			return err
		}
	}
	return nil
}

func (s *Server) purge(r *request, id string) (result any, retErr error) {
	ctx := r.Context()
	var root *os.Root
	var name string
	m, err := s.startPurge(r, id)
	if err != nil {
		return nil, err
	}
	var stagedProfile bool
	defer func() {
		if root != nil {
			root.Close()
		}
		c, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		defer cancel()
		state, e := s.settlePurge(c, m.id)
		if e != nil {
			log.Printf("profile purge %s reconciliation pending (%T)", m.id, e)
		}
		if state == committed {
			retErr = nil
		} else if e != nil && retErr != nil {
			retErr = pendingProfile
		}
	}()
	err = s.txGorm(ctx, func(tx *gorm.DB) error {
		var exists bool
		if err := tx.Model(&models.ViewerAccountPurge{}).
			Where("operation_id = ? AND result IS NULL", m.id).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Select("true").
			Take(&exists).Error; err != nil {
			return pendingProfile
		}
		var acct struct {
			ProfileDir string `gorm:"column:profile_dir"`
			Worker     string `gorm:"column:worker"`
			ArchivedAt *int64 `gorm:"column:archived_at"`
			InstanceID string `gorm:"column:instance_id"`
		}
		err := tx.Table("accounts AS a").
			Joins("JOIN viewer_account_instances AS i ON i.account_id = a.account_id").
			Where("a.account_id = ? AND a.owner_user_id = ?", id, r.owner).
			Clauses(clause.Locking{Strength: "UPDATE", Table: clause.Table{Name: "a"}}).
			Select("a.profile_dir, COALESCE(NULLIF(a.config_id, ''), a.account_id) AS worker, a.archived_at, i.instance_id").
			Take(&acct).Error
		if isNotFound(err) {
			return accountMissing
		}
		if err != nil {
			return err
		}
		profile, worker, instance := acct.ProfileDir, acct.Worker, acct.InstanceID
		abs, err := filepath.Abs(profile)
		if err != nil {
			return err
		}
		if instance != m.instance || abs != m.profile {
			return apiError{412, "ACCOUNT_INSTANCE_CHANGED", "Reload the archived account and confirm its deletion again"}
		}
		if acct.ArchivedAt == nil {
			return apiError{409, "ACCOUNT_NOT_ARCHIVED", "Archive the account before permanent deletion"}
		}
		if err = s.guardPendingGorm(ctx, tx, r.owner, id, profile, m.id); err != nil {
			return err
		}
		var busyCount int64
		if err = tx.Model(&models.AccountLease{}).
			Where("account_id IN ? AND expires_at > ?", []string{id, worker}, time.Now().Unix()).
			Limit(1).
			Count(&busyCount).Error; err != nil {
			return err
		}
		if busyCount > 0 {
			return apiError{409, "ACCOUNT_STILL_RUNNING", "The collector is still draining this account; retry after its lease expires"}
		}
		if err = acquireMutationGorm(ctx, tx, worker, "viewer-purge:"+uuid.NewString()); err != nil {
			var ae apiError
			if errors.As(err, &ae) {
				return apiError{409, "ACCOUNT_STILL_RUNNING", "The account became active; retry after its lease expires"}
			}
			return err
		}
		if m.stamp != 0 {
			root, name, err = s.profileRoot(profile)
			if err != nil {
				return err
			}
			if root != nil {
				_, err = root.Lstat(name)
				if errors.Is(err, os.ErrNotExist) {
					files, e := staged(root, name)
					if e != nil {
						return e
					}
					if len(files) > 0 {
						if e = root.Rename(files[0], name); e != nil {
							return e
						}
						for _, f := range files[1:] {
							if e = root.RemoveAll(f); e != nil {
								return e
							}
						}
						err = nil
					}
				}
				if err == nil {
					if err = root.Rename(name, m.hidden(name)); err != nil {
						return err
					}
					stagedProfile = true
					if err = syncDir(root, filepath.Dir(name)); err != nil {
						return err
					}
				} else if !errors.Is(err, os.ErrNotExist) {
					return err
				}
			}
		}
		counts := object{}
		for _, target := range []struct {
			key   string
			model any
		}{
			{"ruleHits", &models.RuleHit{}},
			{"alertEvents", &models.AlertEvent{}},
			{"assets", &models.MessageAsset{}},
			{"messages", &models.Message{}},
			{"members", &models.GroupMember{}},
			{"historyJobs", &models.HistoryJob{}},
			{"crawlSessions", &models.CrawlSession{}},
			{"crawlCommands", &models.CrawlCommand{}},
			{"users", &models.User{}},
			{"groups", &models.Group{}},
		} {
			res := tx.Where("account_id = ?", id).Delete(target.model)
			if res.Error != nil {
				return res.Error
			}
			counts[target.key] = res.RowsAffected
		}
		if tx.Migrator().HasTable(&models.SpecialFollowRead{}) {
			if res := tx.Where(map[string]any{"account_id": id}).Delete(&models.SpecialFollowRead{}); res.Error != nil {
				return res.Error
			}
		}
		if err = purgeAccountReferences(ctx, tx, id, worker, r.owner); err != nil {
			return err
		}
		result = object{"ok": true, "profileRemoved": stagedProfile, "result": object{"accountId": id, "deleted": counts}}
		return tx.Model(&models.ViewerAccountPurge{}).Where("operation_id = ?", m.id).Update("result", jsonBytes(result)).Error
	})
	if err != nil {
		return nil, err
	}
	return result, nil
}

func purgeAccountReferences(ctx context.Context, tx *gorm.DB, id, worker, owner string) error {
	if err := tx.Where("account_id = ?", id).Delete(&models.AccountOnboardingSession{}).Error; err != nil {
		return err
	}
	if err := tx.Where("account_id IN ?", []string{id, worker}).Delete(&models.AccountLease{}).Error; err != nil {
		return err
	}
	if err := tx.Where("worker_key IN ?", []string{id, worker}).Delete(&models.WorkerHeartbeat{}).Error; err != nil {
		return err
	}
	var matchingRules []models.MonitorRule
	if err := tx.Select("id, source_accounts").
		Where("jsonb_exists(source_accounts, ?) AND owner_user_id = ?", id, owner).
		Find(&matchingRules).Error; err != nil {
		return err
	}
	now := time.Now().Unix()
	for _, rule := range matchingRules {
		var accounts []string
		_ = json.Unmarshal([]byte(rule.SourceAccounts), &accounts)
		filtered := make([]string, 0, len(accounts))
		for _, a := range accounts {
			if a != id {
				filtered = append(filtered, a)
			}
		}
		if err := tx.Model(&models.MonitorRule{}).
			Where("id = ?", rule.ID).
			Updates(map[string]any{
				"source_accounts": string(jsonBytes(filtered)),
				"updated_at":      now,
			}).Error; err != nil {
			return err
		}
	}
	if err := tx.Where("account_id = ? AND owner_user_id = ?", id, owner).Delete(&models.Account{}).Error; err != nil {
		return err
	}
	if len(matchingRules) > 0 {
		pgnotify.Notify(ctx, tx, pgnotify.ChannelMonitorRules)
	}
	return nil
}
