package viewer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"weibogroup/internal/models"
)

// An intent is committed before touching the filesystem. The actual DELETE
// locks it before staging anything and saves its HTTP result in the same
// transaction as the account deletion. Recovery takes the same lock: seeing
// an empty result under the lock means nothing committed, even after a crash.
type purgeIntent struct {
	id, instance, owner, account, profile string
	stamp                                 int64
}

func (m purgeIntent) hidden(name string) string {
	return (removal{ID: m.id, Stamp: m.stamp, Path: name}).hidden()
}

// A tagged retry addresses one committed receipt, even if a different
// incarnation now has its own unfinished lifecycle operation.
func (s *Server) previousPurge(r *request, id string) (any, error) {
	ctx := r.Context()
	match := r.Header.Get("If-Match")
	if match == "" {
		return nil, apiError{428, "ACCOUNT_INSTANCE_REQUIRED", "Reload the archived account and confirm its deletion"}
	}
	if len(r.Header.Values("If-Match")) != 1 || len(match) != 38 || match[0] != '"' || match[37] != '"' || uuid.Validate(match[1:37]) != nil {
		return nil, apiError{412, "ACCOUNT_INSTANCE_CHANGED", "Confirm the instance displayed for the archived account"}
	}
	var rec struct {
		OperationID string `gorm:"column:operation_id"`
		Result      []byte `gorm:"column:result"`
		Settled     bool   `gorm:"column:settled"`
	}
	err := s.gdb(ctx).Model(&models.ViewerAccountPurge{}).
		Where("owner_user_id = ? AND account_id = ? AND '\"' || instance_id::text || '\"' = ? AND result IS NOT NULL", r.owner, id, match).
		Select("operation_id, result, settled").
		Take(&rec).Error
	if isNotFound(err) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !rec.Settled {
		if _, err = s.settlePurge(ctx, rec.OperationID); err != nil {
			return nil, pendingProfile
		}
	}
	return json.RawMessage(rec.Result), nil
}

func (s *Server) startPurge(r *request, id string) (*purgeIntent, error) {
	ctx := r.Context()
	match := r.Header.Get("If-Match")
	m := purgeIntent{id: uuid.NewString(), owner: r.owner, account: id, stamp: time.Now().UnixMilli()}
	var acct struct {
		InstanceID string `gorm:"column:instance_id"`
		ProfileDir string `gorm:"column:profile_dir"`
		Archived   bool   `gorm:"column:archived"`
	}
	err := s.gdb(ctx).Table("accounts AS a").
		Joins("JOIN viewer_account_instances AS i ON i.account_id = a.account_id").
		Where("a.account_id = ? AND a.owner_user_id = ?", id, r.owner).
		Select("i.instance_id, a.profile_dir, a.archived_at IS NOT NULL AS archived").
		Take(&acct).Error
	if isNotFound(err) {
		return nil, accountMissing
	}
	if err != nil {
		return nil, err
	}
	m.instance, m.profile = acct.InstanceID, acct.ProfileDir
	archived := acct.Archived
	tag := `"` + m.instance + `"`
	if match != tag {
		return nil, apiError{412, "ACCOUNT_INSTANCE_CHANGED", "Reload the archived account and confirm its deletion again"}
	}
	if !archived {
		return nil, apiError{409, "ACCOUNT_NOT_ARCHIVED", "Archive the account before permanent deletion"}
	}
	r.w.Header().Set("ETag", tag)
	if err = s.reconcileAccount(ctx, r.owner, id, m.profile); err != nil {
		return nil, err
	}
	m.profile, err = filepath.Abs(m.profile)
	if err != nil {
		return nil, err
	}
	if r.q.Get("deleteProfile") == "0" {
		m.stamp = 0
	} else {
		root, _, e := s.profileRoot(m.profile)
		if e != nil {
			return nil, e
		}
		if root == nil {
			m.stamp = 0
		} else {
			root.Close()
		}
	}
	rec := models.ViewerAccountPurge{
		OperationID: m.id,
		InstanceID:  &m.instance,
		OwnerUserID: m.owner,
		AccountID:   id,
		ProfileDir:  m.profile,
		Stamp:       m.stamp,
	}
	err = s.gdb(ctx).Select("OperationID", "InstanceID", "OwnerUserID", "AccountID", "ProfileDir", "Stamp").Create(&rec).Error
	return &m, err
}

func (s *Server) settlePurge(ctx context.Context, id string) (purgeOutcome, error) {
	state := uncertain
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		var p struct {
			OperationID string `gorm:"column:operation_id"`
			InstanceID  string `gorm:"column:instance_id"`
			OwnerUserID string `gorm:"column:owner_user_id"`
			AccountID   string `gorm:"column:account_id"`
			ProfileDir  string `gorm:"column:profile_dir"`
			Stamp       int64  `gorm:"column:stamp"`
			Done        bool   `gorm:"column:done"`
			Settled     bool   `gorm:"column:settled"`
		}
		err := tx.Model(&models.ViewerAccountPurge{}).
			Clauses(clause.Locking{Strength: "UPDATE", Options: "NOWAIT"}).
			Where("operation_id = ?", id).
			Select("operation_id, instance_id, owner_user_id, account_id, profile_dir, stamp, result IS NOT NULL AS done, settled").
			Take(&p).Error
		if isNotFound(err) {
			state = aborted
			return nil
		}
		if err != nil {
			return err
		}
		m := purgeIntent{
			id:       p.OperationID,
			instance: p.InstanceID,
			owner:    p.OwnerUserID,
			account:  p.AccountID,
			profile:  p.ProfileDir,
			stamp:    p.Stamp,
		}
		done, settled := p.Done, p.Settled
		if m.stamp < 0 || !filepath.IsAbs(m.profile) || filepath.Clean(m.profile) != m.profile || m.owner == "" || m.account == "" {
			return pendingProfile
		}
		if done {
			state = committed
		} else {
			state = aborted
		}
		if settled {
			return nil
		}
		if err := advisoryXactLock(tx, "weibogroup:profile:"+m.profile); err != nil {
			return err
		}
		if m.stamp != 0 {
			root, name, err := s.profileRoot(m.profile)
			if err != nil {
				return err
			}
			if root == nil {
				return pendingProfile
			}
			defer root.Close()
			hidden := m.hidden(name)
			_, err = root.Lstat(hidden)
			if err == nil {
				if done {
					if err = discardStaged(ctx, tx, root, hidden); err != nil {
						return err
					}
				} else {
					var acctRow struct {
						ProfileDir  string `gorm:"column:profile_dir"`
						OwnerUserID string `gorm:"column:owner_user_id"`
						InstanceID  string `gorm:"column:instance_id"`
					}
					err = tx.Table("accounts AS a").
						Joins("JOIN viewer_account_instances AS i ON i.account_id = a.account_id").
						Where("a.account_id = ?", m.account).
						Clauses(clause.Locking{Strength: "UPDATE", Table: clause.Table{Name: "a"}}).
						Select("a.profile_dir, a.owner_user_id, i.instance_id").
						Take(&acctRow).Error
					if err != nil {
						return err
					}
					target, err := filepath.Abs(acctRow.ProfileDir)
					if err != nil {
						return err
					}
					if target != m.profile || acctRow.OwnerUserID != m.owner || acctRow.InstanceID != m.instance {
						return pendingProfile
					}
					if err = restoreAbsent(root, hidden, name); err != nil {
						return err
					}
				}
				if err = syncDir(root, filepath.Dir(name)); err != nil {
					return err
				}
			} else if errors.Is(err, os.ErrNotExist) {
				if err = checkOperationStage(root, name, m.id); err != nil {
					return err
				}
			} else {
				return err
			}
		} else {
			// Zero normally means a database-only purge. A stage bearing the
			// operation ID is contradictory evidence even with this valid value.
			root, name, err := s.profileRoot(m.profile)
			if err != nil && !errors.Is(err, unsafeProfile) {
				return err
			}
			if root != nil {
				defer root.Close()
				if err = checkOperationStage(root, name, m.id); err != nil {
					return err
				}
			}
		}
		if done {
			return tx.Model(&models.ViewerAccountPurge{}).Where("operation_id = ?", id).Update("settled", true).Error
		}
		return tx.Where("operation_id = ?", id).Delete(&models.ViewerAccountPurge{}).Error
	})
	return state, err
}

// An absent expected name can mean the rename never ran or recovery already
// finished. A sibling with this operation ID is positive evidence to retain.
func checkOperationStage(root *os.Root, name, id string) error {
	dir, err := root.Open(filepath.Dir(name))
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return err
	}
	defer dir.Close()
	entries, err := dir.Readdirnames(-1)
	if err != nil {
		return err
	}
	for _, entry := range entries {
		if strings.Contains(entry, ".deleting-") && strings.HasSuffix(entry, "-"+id) {
			return pendingProfile
		}
	}
	return nil
}

// Protect a historical directory name already claimed as a live profile.
// An older writer can persist relative paths; compare them as the Viewer does.
func discardStaged(ctx context.Context, tx *gorm.DB, root *os.Root, hidden string) error {
	var paths []string
	if err := tx.WithContext(ctx).Model(&models.Account{}).Pluck("profile_dir", &paths).Error; err != nil {
		return err
	}
	target := filepath.Join(root.Name(), hidden)
	for _, path := range paths {
		abs, err := filepath.Abs(path)
		if err != nil {
			return err
		}
		if abs == target || strings.HasPrefix(abs, target+string(filepath.Separator)) || strings.HasPrefix(target, abs+string(filepath.Separator)) {
			return pendingProfile
		}
	}
	return root.RemoveAll(hidden)
}

func (s *Server) reconcileAccount(ctx context.Context, owner, id, path string) error {
	var current sql.NullString
	err := s.gdb(ctx).Model(&models.Account{}).Where("account_id = ? AND owner_user_id = ?", id, owner).Select("profile_dir").Take(&current).Error
	if err != nil && !isNotFound(err) {
		return err
	}
	if path == "" && current.Valid {
		path = current.String
	}
	if path != "" {
		path, err = filepath.Abs(path)
		if err != nil {
			return err
		}
	}
	if err = s.pendingLegacyRemovals(ctx, owner, id, path, true); err != nil {
		return err
	}
	var ids []string
	if err = s.gdb(ctx).Model(&models.ViewerAccountPurge{}).
		Where("NOT settled AND ((owner_user_id = ? AND account_id = ?) OR profile_dir = ?)", owner, id, path).
		Pluck("operation_id", &ids).Error; err != nil {
		return err
	}
	for _, op := range ids {
		if _, err = s.settlePurge(ctx, op); err != nil {
			return pendingProfile
		}
	}
	return nil
}

func (s *Server) guardPendingGorm(ctx context.Context, tx *gorm.DB, owner, id, path, except string) error {
	abs, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	var count int64
	err = tx.WithContext(ctx).Model(&models.ViewerAccountPurge{}).
		Where("NOT settled AND operation_id::text <> ? AND ((owner_user_id = ? AND account_id = ?) OR profile_dir = ?)", except, owner, id, abs).
		Count(&count).Error
	if err != nil {
		return err
	}
	if count > 0 {
		return pendingProfile
	}
	return s.pendingLegacyRemovals(ctx, owner, id, path, false)
}
