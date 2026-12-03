package viewer

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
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
	var intent *removal
	outcome := aborted
	tx, err := s.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer func() {
		// Release the transaction before recovery; PG_POOL_MAX=1 is supported.
		_ = tx.Rollback()
		if root == nil {
			return
		}
		defer root.Close()
		if intent != nil {
			state, err := s.completeRemoval(root, *intent, outcome)
			if state == committed {
				retErr = nil
			} else if err != nil {
				retErr = pendingProfile
			}
		}
	}()
	var profile, worker, version string
	var archived sql.NullInt64
	err = tx.QueryRowContext(ctx, "select profile_dir,coalesce(nullif(config_id,''),account_id),archived_at,xmin::text from accounts where account_id=$1 and owner_user_id=$2 for update", id, r.owner).Scan(&profile, &worker, &archived, &version)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, accountMissing
	}
	if err != nil {
		return nil, err
	}
	if !archived.Valid {
		return nil, apiError{409, "ACCOUNT_NOT_ARCHIVED", "Archive the account before permanent deletion"}
	}
	if err = s.pendingRemovals(ctx, r.owner, id, profile, false); err != nil {
		return nil, err
	}
	var busy bool
	if err = tx.QueryRowContext(ctx, "select exists(select 1 from account_leases where account_id in ($1,$2) and expires_at>"+epoch+")", id, worker).Scan(&busy); err != nil {
		return nil, err
	}
	if busy {
		return nil, apiError{409, "ACCOUNT_STILL_RUNNING", "The collector is still draining this account; retry after its lease expires"}
	}
	if err = acquireMutation(ctx, tx, worker, "viewer-purge:"+uuid.NewString()); err != nil {
		var ae apiError
		if errors.As(err, &ae) {
			return nil, apiError{409, "ACCOUNT_STILL_RUNNING", "The account became active; retry after its lease expires"}
		}
		return nil, err
	}
	if r.q.Get("deleteProfile") != "0" {
		root, name, err = s.profileRoot(profile)
		if err != nil {
			return nil, err
		}
		if root != nil {
			_, err = root.Lstat(name)
			if errors.Is(err, os.ErrNotExist) {
				files, e := staged(root, name)
				if e != nil {
					return nil, e
				}
				if len(files) > 0 {
					if e = root.Rename(files[0], name); e != nil {
						return nil, e
					}
					for _, f := range files[1:] {
						if e = root.RemoveAll(f); e != nil {
							return nil, e
						}
					}
					err = nil
				}
			}
			if err == nil {
				var xid string
				var databaseOID uint32
				if err = tx.QueryRowContext(ctx, "select pg_current_xact_id()::text,oid from pg_database where datname=current_database()").Scan(&xid, &databaseOID); err != nil {
					return nil, err
				}
				m := removal{ID: uuid.NewString(), XID: xid, DatabaseOID: databaseOID, RowVersion: version, Account: id, Owner: r.owner, Path: name, Stamp: time.Now().UnixMilli()}
				if err = m.save(root); err != nil {
					return nil, err
				}
				intent = &m
				if err = root.Rename(name, m.hidden()); err != nil {
					return nil, err
				}
				if err = syncDir(root, filepath.Dir(name)); err != nil {
					return nil, err
				}
			} else if !errors.Is(err, os.ErrNotExist) {
				return nil, err
			}
		}
	}
	counts := object{}
	for _, table := range [][2]string{{"rule_hits", "ruleHits"}, {"alert_events", "alertEvents"}, {"message_assets", "assets"}, {"messages", "messages"}, {"group_members", "members"}, {"history_jobs", "historyJobs"}, {"crawl_sessions", "crawlSessions"}, {"crawl_commands", "crawlCommands"}, {"users", "users"}, {"groups", "groups"}} {
		res, err := tx.ExecContext(ctx, "delete from "+table[0]+" where account_id=$1", id)
		if err != nil {
			return nil, err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return nil, err
		}
		counts[table[1]] = n
	}
	if err = purgeAccountReferences(ctx, tx, id, worker, r.owner); err != nil {
		return nil, err
	}
	result = object{"ok": true, "profileRemoved": intent != nil, "result": object{"accountId": id, "deleted": counts}}
	err = tx.Commit()
	outcome = commitOutcome(err)
	return result, err
}

func purgeAccountReferences(ctx context.Context, tx *sql.Tx, id, worker, owner string) error {
	for _, q := range []struct {
		sql  string
		args []any
	}{
		{"delete from account_onboarding_sessions where account_id=$1", []any{id}},
		{"delete from account_leases where account_id in($1,$2)", []any{id, worker}},
		{"delete from worker_heartbeats where worker_key in($1,$2)", []any{id, worker}},
		{"update monitor_rules set source_accounts=coalesce((select jsonb_agg(item) from jsonb_array_elements_text(source_accounts) item where item<>$1),'[]'::jsonb),updated_at=" + epoch + " where source_accounts ? $1 and owner_user_id=$2", []any{id, owner}},
		{"delete from accounts where account_id=$1 and owner_user_id=$2", []any{id, owner}},
	} {
		if _, err := tx.ExecContext(ctx, q.sql, q.args...); err != nil {
			return err
		}
	}
	return nil
}
