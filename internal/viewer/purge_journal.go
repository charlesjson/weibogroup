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
	var op string
	var out []byte
	var settled bool
	err := s.db.QueryRowContext(ctx, `select operation_id,result,settled from viewer_account_purges
			where owner_user_id=$1 and account_id=$2 and '"'||instance_id::text||'"'=$3 and result is not null limit 1`, r.owner, id, match).Scan(&op, &out, &settled)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, err
	}
	if !settled {
		if _, err = s.settlePurge(ctx, op); err != nil {
			return nil, pendingProfile
		}
	}
	return json.RawMessage(out), nil
}

func (s *Server) startPurge(r *request, id string) (*purgeIntent, error) {
	ctx := r.Context()
	match := r.Header.Get("If-Match")
	m := purgeIntent{id: uuid.NewString(), owner: r.owner, account: id, stamp: time.Now().UnixMilli()}
	var archived bool
	err := s.db.QueryRowContext(ctx, `select i.instance_id,a.profile_dir,a.archived_at is not null
 from accounts a join viewer_account_instances i using(account_id) where a.account_id=$1 and a.owner_user_id=$2`, id, r.owner).Scan(&m.instance, &m.profile, &archived)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, accountMissing
	}
	if err != nil {
		return nil, err
	}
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
	_, err = s.db.ExecContext(ctx, `insert into viewer_account_purges(operation_id,instance_id,owner_user_id,account_id,profile_dir,stamp) values($1,$2,$3,$4,$5,$6)`, m.id, m.instance, m.owner, id, m.profile, m.stamp)
	return &m, err
}

func (s *Server) settlePurge(ctx context.Context, id string) (purgeOutcome, error) {
	state := uncertain
	err := transaction(ctx, s.db, func(tx *sql.Tx) error {
		var m purgeIntent
		var done, settled bool
		err := tx.QueryRowContext(ctx, `select operation_id,instance_id,owner_user_id,account_id,profile_dir,stamp,result is not null,settled from viewer_account_purges where operation_id=$1 for update nowait`, id).Scan(&m.id, &m.instance, &m.owner, &m.account, &m.profile, &m.stamp, &done, &settled)
		if errors.Is(err, sql.ErrNoRows) {
			state = aborted
			return nil
		}
		if err != nil {
			return err
		}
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
		if _, err := tx.ExecContext(ctx, "select pg_advisory_xact_lock(hashtext($1))", "weibogroup:profile:"+m.profile); err != nil {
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
					var profile, owner, instance string
					err = tx.QueryRowContext(ctx, `select a.profile_dir,a.owner_user_id,i.instance_id from accounts a join viewer_account_instances i using(account_id) where account_id=$1 for update of a`, m.account).Scan(&profile, &owner, &instance)
					if err != nil {
						return err
					}
					target, err := filepath.Abs(profile)
					if err != nil {
						return err
					}
					if target != m.profile || owner != m.owner || instance != m.instance {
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
			_, err = tx.ExecContext(ctx, "update viewer_account_purges set settled=true where operation_id=$1", id)
		} else {
			_, err = tx.ExecContext(ctx, "delete from viewer_account_purges where operation_id=$1", id)
		}
		return err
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
func discardStaged(ctx context.Context, tx *sql.Tx, root *os.Root, hidden string) error {
	rows, err := tx.QueryContext(ctx, "select profile_dir from accounts")
	if err != nil {
		return err
	}
	target := filepath.Join(root.Name(), hidden)
	for rows.Next() {
		var path string
		if err := rows.Scan(&path); err != nil {
			rows.Close()
			return err
		}
		path, err = filepath.Abs(path)
		if err != nil {
			rows.Close()
			return err
		}
		if path == target || strings.HasPrefix(path, target+string(filepath.Separator)) || strings.HasPrefix(target, path+string(filepath.Separator)) {
			rows.Close()
			return pendingProfile
		}
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	return root.RemoveAll(hidden)
}

func (s *Server) reconcileAccount(ctx context.Context, owner, id, path string) error {
	var current sql.NullString
	err := s.db.QueryRowContext(ctx, "select profile_dir from accounts where account_id=$1 and owner_user_id=$2", id, owner).Scan(&current)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if path == "" {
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
	rows, err := s.db.QueryContext(ctx, `select operation_id from viewer_account_purges where not settled and ((owner_user_id=$1 and account_id=$2) or profile_dir=$3)`, owner, id, path)
	if err != nil {
		return err
	}
	ids := []string{}
	for rows.Next() {
		var op string
		if err := rows.Scan(&op); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, op)
	}
	err = rows.Err()
	rows.Close()
	if err != nil {
		return err
	}
	for _, op := range ids {
		if _, err = s.settlePurge(ctx, op); err != nil {
			return pendingProfile
		}
	}
	return nil
}

func (s *Server) guardPending(ctx context.Context, tx *sql.Tx, owner, id, path, except string) error {
	abs, err := filepath.Abs(path)
	if err != nil {
		return err
	}
	var blocked bool
	err = tx.QueryRowContext(ctx, `select exists(select 1 from viewer_account_purges where not settled and operation_id::text<>$4 and ((owner_user_id=$1 and account_id=$2) or profile_dir=$3))`, owner, id, abs, except).Scan(&blocked)
	if err != nil {
		return err
	}
	if blocked {
		return pendingProfile
	}
	return s.pendingLegacyRemovals(ctx, owner, id, path, false)
}
