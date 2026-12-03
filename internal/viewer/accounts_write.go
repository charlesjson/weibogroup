package viewer

import (
	"context"
	"database/sql"
	"errors"
	"math"
	"path/filepath"
	"strings"

	"github.com/google/uuid"
	"github.com/lib/pq"

	"weibogroup/internal/jsvalue"
)

const managedFields = `a.account_id "accountId",a.owner_user_id "ownerUserId",a.config_id "configId",a.label,a.profile_dir "profileDir",a.uid,a.screen_name "screenName",a.avatar_url "avatarUrl",a.enabled,a.archived_at "archivedAt",a.session_generation "sessionGeneration",a.cookies_json "cookiesJson"`

var accountMissing = apiError{404, "ACCOUNT_NOT_FOUND", "Account not found"}
var alreadyOwned = apiError{409, "ACCOUNT_ALREADY_OWNED", "This Weibo account already belongs to another user"}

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
	if r.routeMethod == "GET" {
		rows, err := s.rows(ctx, `select (select i.instance_id from viewer_account_instances i where i.account_id=a.account_id and exists(select 1 from viewer_account_purges p where p.account_id=a.account_id and p.owner_user_id=a.owner_user_id and p.result is not null)) "purgeConfirmation",a.account_id "accountId",a.config_id "configId",a.label,a.profile_dir "profileDir",a.uid,a.screen_name "screenName",a.avatar_url "avatarUrl",a.enabled<>0 enabled,
 a.archived_at "archivedAt",a.display_order "displayOrder",a.session_status "sessionStatus",
 (select count(*) from groups g where g.account_id=a.account_id) "groupCount",(select coalesce(sum(message_count),0) from group_message_counts c where c.account_id=a.account_id) "messageCount"
 from accounts a where owner_user_id=$1 and case $2::text when 'active' then archived_at is null when 'archived' then archived_at is not null else true end order by display_order nulls last,account_id`, r.owner, r.q.Get("state"))
		for _, a := range rows {
			if a["purgeConfirmation"] == nil {
				delete(a, "purgeConfirmation")
			}
		}
		return object{"accounts": rows}, err
	}
	if r.routeMethod == "DELETE" {
		if result, err := s.previousPurge(r, id); result != nil || err != nil {
			return result, err
		}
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
	if r.routeMethod == "DELETE" {
		return s.purge(r, id)
	}
	var result any = object{"ok": true}
	err := transaction(ctx, s.db, func(tx *sql.Tx) error {
		if r.Pattern == "PATCH /api/admin/accounts/order" {
			ids := orderedIDs(r.body["accountIds"])
			var current []string
			err := tx.QueryRowContext(ctx, "select coalesce(array_agg(account_id),array[]::text[]) from(select account_id from accounts where owner_user_id=$1 and archived_at is null order by account_id for update) v", r.owner).Scan(pq.Array(&current))
			if err != nil {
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
			_, err = tx.ExecContext(ctx, "update accounts a set display_order=v.n-1 from unnest($2::text[]) with ordinality v(id,n) where a.owner_user_id=$1 and a.account_id=v.id", r.owner, pq.Array(ids))
			return err
		}
		if id == "" {
			id = txt(r.body["accountId"])
			label := txt(r.body["label"])
			if label == "" {
				label = id
			}
			// The collector locks the verified UID before it claims this lease.
			if _, err := tx.ExecContext(ctx, "select pg_advisory_xact_lock(hashtext($1))", "weibogroup:weibo-uid:"+id); err != nil {
				return err
			}
			var takenID, owner string
			var archived sql.NullInt64
			err := tx.QueryRowContext(ctx, "select account_id,owner_user_id,archived_at from accounts where account_id=$1 or uid=$1 order by (account_id=$1) desc limit 1", id).Scan(&takenID, &owner, &archived)
			if err == nil {
				if takenID == id && owner == r.owner && archived.Valid {
					return apiError{409, "ACCOUNT_ARCHIVED", "Restore the archived account instead of creating another account with the same ID"}
				}
				if takenID != id {
					return apiError{409, "ACCOUNT_ALREADY_OWNED", "This Weibo identity is already bound"}
				}
				return alreadyOwned
			}
			if !errors.Is(err, sql.ErrNoRows) {
				return err
			}
			lease := "viewer-create:" + uuid.NewString()
			if err := acquireMutation(ctx, tx, id, lease); err != nil {
				return err
			}
			path, err := s.checkProfile(ctx, tx, txt(r.body["profileDir"]), id, r.owner)
			if err != nil {
				return err
			}
			if err := s.cleanStaged(path); err != nil {
				return err
			}
			_, err = tx.ExecContext(ctx, "insert into accounts(account_id,owner_user_id,profile_dir,label,enabled,updated_at) values($1,$2,$3,$4,$5::boolean::int,"+epoch+")", id, r.owner, path, label, r.body["enabled"] != false)
			if err != nil {
				return err
			}
			if _, err = tx.ExecContext(ctx, "delete from account_leases where account_id=$1 and owner=$2", id, lease); err != nil {
				return err
			}
		} else {
			acct, err := row(ctx, tx, "select "+managedFields+" from accounts a where a.account_id=$1 and owner_user_id=$2 for update", id, r.owner)
			if errors.Is(err, sql.ErrNoRows) {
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
			if err := s.guardPending(ctx, tx, r.owner, id, txt(acct["profileDir"]), ""); err != nil {
				return err
			}
			switch {
			case r.PathValue("groupId") != "":
				return s.track(r, tx, id, r.PathValue("groupId"))
			case r.Pattern == "PATCH /api/admin/accounts/{accountId}/groups/order":
				_, err = tx.ExecContext(ctx, "update groups g set display_order=v.n-1,updated_at="+epoch+" from unnest($2::text[]) with ordinality v(id,n) where g.account_id=$1 and g.group_id=v.id", id, pq.Array(orderedIDs(r.body["groupIds"])))
				return err
			case r.Pattern == "POST /api/admin/accounts/{accountId}/archive":
				for _, statement := range []string{"update accounts set enabled=0,archived_at=coalesce(archived_at," + epoch + "),updated_at=" + epoch + " where account_id=$1", "update history_jobs set status='canceled',completion_reason='operator',finished_at=" + epoch + ",paused_at=null,lease_owner=null,lease_expires_at=null,updated_at=" + epoch + " where account_id=$1 and status in ('queued','running','paused','canceling')", "update crawl_commands set status='expired',error='account archived',updated_at=" + epoch + " where account_id=$1 and status in ('pending','running')"} {
					if _, err := tx.ExecContext(ctx, statement, id); err != nil {
						return err
					}
				}
				return nil
			case r.Pattern == "POST /api/admin/accounts/{accountId}/restore":
				if acct["archivedAt"] == nil {
					return apiError{404, "ACCOUNT_NOT_FOUND", "Archived account not found"}
				}
				_, err = tx.ExecContext(ctx, "update accounts set enabled=0,archived_at=null,updated_at="+epoch+" where account_id=$1", id)
				return err
			}
			if acct["archivedAt"] != nil {
				return apiError{409, "ACCOUNT_ARCHIVED", "Restore the account before editing it"}
			}
			var path any
			if raw, ok := r.body["profileDir"]; ok {
				path, err = s.checkProfile(ctx, tx, txt(raw), id, r.owner)
				if err != nil {
					return err
				}
			}
			_, err = tx.ExecContext(ctx, "update accounts set label=$2,profile_dir=coalesce($3,profile_dir),enabled=coalesce($4::boolean::int,enabled),updated_at="+epoch+" where account_id=$1", id, opt(jsvalue.Trim(txt(r.body["label"]))), path, r.body["enabled"])
			if err != nil {
				return err
			}
		}
		acct, err := row(ctx, tx, "select "+managedFields+" from accounts a where account_id=$1 and owner_user_id=$2", id, r.owner)
		result = object{"ok": true, "account": acct}
		return err
	})
	if constraint(err, "uq_accounts_profile_dir") {
		return nil, apiError{409, "PROFILE_PATH_CONFLICT", "profileDir is already assigned to another account"}
	}
	return result, err
}

func acquireMutation(ctx context.Context, tx *sql.Tx, key, owner string) error {
	res, err := tx.ExecContext(ctx, "insert into account_leases(account_id,owner,expires_at,acquired_at,updated_at) values($1,$2,"+epoch+"+300,"+epoch+","+epoch+") on conflict(account_id) do update set owner=excluded.owner,expires_at=excluded.expires_at,acquired_at=excluded.acquired_at,updated_at=excluded.updated_at where account_leases.expires_at<="+epoch+" or account_leases.expires_at>"+epoch+"+3000", key, owner)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return apiError{409, "ACCOUNT_BUSY", "This Weibo account is currently being added by another operation"}
	}
	return nil
}

func (s *Server) checkProfile(ctx context.Context, tx *sql.Tx, value, id, owner string) (string, error) {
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
	if _, err = tx.ExecContext(ctx, "select pg_advisory_xact_lock(hashtext($1))", "weibogroup:profile:"+path); err != nil {
		return "", err
	}
	// Old-style tombstone names are legal profile names. Reserve only the
	// actual staged path while this particular operation still owns it.
	var staged bool
	if err = tx.QueryRowContext(ctx, `select exists(select 1 from viewer_account_purges where not settled and stamp>0 and profile_dir||'.deleting-'||stamp::text||'-'||operation_id::text=$1)`, path).Scan(&staged); err != nil {
		return "", err
	}
	if staged {
		return "", apiError{409, "PROFILE_PATH_CONFLICT", "Profile is staged for an account operation"}
	}
	if err = s.guardPending(ctx, tx, owner, id, path, ""); err != nil {
		return "", err
	}
	rows, err := tx.QueryContext(ctx, "select profile_dir from accounts where account_id<>$1", id)
	if err != nil {
		return "", err
	}
	defer rows.Close()
	for rows.Next() {
		var other string
		if err = rows.Scan(&other); err != nil {
			return "", err
		}
		other, err = filepath.Abs(other)
		if err != nil {
			return "", err
		}
		if path == other || strings.HasPrefix(path, other+string(filepath.Separator)) || strings.HasPrefix(other, path+string(filepath.Separator)) || strings.HasPrefix(path, other+".deleting-") || strings.HasPrefix(other, path+".deleting-") {
			return "", apiError{409, "PROFILE_PATH_CONFLICT", "profileDir overlaps another Weibo account profile"}
		}
	}
	return path, rows.Err()
}

func (s *Server) track(r *request, tx *sql.Tx, id, g string) error {
	ctx := r.Context()
	tracked := r.body["tracked"] == true
	res, err := tx.ExecContext(ctx, "update groups set tracked=$3::boolean::int,updated_at="+epoch+" where account_id=$1 and group_id=$2", id, g, tracked)
	if err != nil {
		return err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return apiError{404, "GROUP_NOT_FOUND", "Group not found"}
	}
	if !tracked {
		return nil
	}
	if pages := int(math.Floor(s.cfg.HistoryScrollPages)); s.cfg.HistoryScrollPages > 0 {
		pages = max(1, min(10000, pages))
		_, err = tx.ExecContext(ctx, `insert into history_jobs(account_id,group_id,status,job_kind,request_count,requested_pages,interval_seconds,cursor_mid,payload_json,created_at,updated_at)
 select $1,$2,'queued','initial-backfill',$3,$4,6,coalesce((select session_oldest from crawl_sessions where account_id=$1 and group_id=$2 and session_newest<>'0' and session_oldest<>'0' order by `+midOrder("session_oldest")+`,id limit 1),'0'),jsonb_build_object('pageBudget',$4::int),`+epoch+","+epoch+` where not exists(select 1 from history_jobs where account_id=$1 and group_id=$2 and job_kind='initial-backfill' and status in ('succeeded','running','paused','queued','canceling')) on conflict do nothing`, id, g, s.cfg.QueryCount, pages)
		if err != nil {
			return err
		}
	}
	_, err = tx.ExecContext(ctx, `insert into history_jobs(account_id,group_id,status,job_kind,request_count,requested_pages,interval_seconds,payload_json,created_at,updated_at,next_run_at) values($1,$2,'queued','profile-sync',0,1,86400,'{"intervalSeconds":86400}',`+epoch+","+epoch+","+epoch+") on conflict do nothing", id, g)
	return err
}
