package viewer

import "database/sql"

func (s *Server) repairFIDs(r *request) (any, error) {
	ctx := r.Context()
	var total, queued int
	err := transaction(ctx, s.db, func(tx *sql.Tx) error {
		// Lock account rows in key order. The legacy collector's active-command
		// unique index independently arbitrates other producers and concurrent claims.
		rows, err := tx.QueryContext(ctx, "select account_id from accounts where owner_user_id=$1 order by account_id for share", r.owner)
		if err != nil {
			return err
		}
		for rows.Next() {
			var id string
			if err = rows.Scan(&id); err != nil {
				rows.Close()
				return err
			}
		}
		if err = rows.Err(); err != nil {
			rows.Close()
			return err
		}
		if err = rows.Close(); err != nil {
			return err
		}
		_, err = tx.ExecContext(ctx, `update crawl_commands c set status='expired',error=case when c.status='running' then 'command expired before collector completed it' else 'command expired before collector claimed it' end,updated_at=`+epoch+` from accounts a where a.account_id=c.account_id and a.owner_user_id=$1 and c.status in ('pending','running') and c.expires_at<=`+epoch, r.owner)
		if err != nil {
			return err
		}
		return tx.QueryRowContext(ctx, `with targets as materialized(select m.account_id,m.group_id,count(*) n from message_assets m join accounts a using(account_id) where a.owner_user_id=$1 and m.asset_type='fid' and (m.url is null or m.url='') group by m.account_id,m.group_id),
 pushed as(insert into crawl_commands(account_id,group_id,kind,status,expires_at,created_at,updated_at) select account_id,group_id,'repair-fids','pending',`+epoch+"+300,"+epoch+","+epoch+` from targets order by account_id,group_id on conflict do nothing)
 select coalesce(sum(n),0),count(*) from targets`, r.owner).Scan(&total, &queued)
	})
	return object{"ok": true, "total": total, "updated": 0, "failed": 0, "queued": queued}, err
}
func (s *Server) queueStatus(r *request) (any, error) {
	ctx := r.Context()
	external := r.URL.Path == "/api/v1/collection/status"
	var now int
	if err := s.db.QueryRowContext(ctx, "select "+epoch).Scan(&now); err != nil {
		return nil, err
	}
	account := ""
	page := ""
	args := []any{r.owner, now}
	limit, offset := r.num("limit", 20), r.num("offset", 0)
	if external {
		account = r.q.Get("accountId")
		if account != "" {
			var ok bool
			if err := s.db.QueryRowContext(ctx, "select exists(select 1 from accounts where account_id=$1 and owner_user_id=$2)", account, r.owner).Scan(&ok); err != nil {
				return nil, err
			}
			if !ok {
				return nil, accountMissing
			}
		}
		args = append(args, opt(account), limit+1, offset)
		page = " and ($3::text is null or a.account_id=$3) order by a.account_id limit $4 offset $5"
	} else {
		page = " order by a.account_id"
	}
	rows, err := s.rows(ctx, `select a.account_id "accountId",a.label,a.screen_name "screenName",a.enabled=1 enabled,a.session_status "sessionStatus",a.session_checked_at "sessionCheckedAt",coalesce(h.breaker_state,'unknown') "breakerState",coalesce(nullif(a.config_id,''),a.account_id) "workerKey",
 coalesce($2::int-h.last_beat_at<=90,false) online,coalesce(l.expires_at>$2,false) "workerLeaseActive",case when l.expires_at>$2 then l.owner end "leaseOwner",l.expires_at "leaseExpiresAt",h.last_beat_at "lastBeatAt",h.last_realtime_at "lastRealtimeAt",h.last_poll_ok_at "lastPollOkAt",coalesce(h.requests_last_min,0) "requestsLastMin",j.depth "queueDepth",j.oldest "oldestDueAt",j.failed "failedJobs24h",(select count(*) from crawl_commands c where c.account_id=a.account_id and c.status='pending' and c.expires_at>$2) "pendingCommands"
 from accounts a left join worker_heartbeats h on h.worker_key=coalesce(nullif(a.config_id,''),a.account_id) left join account_leases l on l.account_id=coalesce(nullif(a.config_id,''),a.account_id)
 cross join lateral(select count(*) filter(where status in ('queued','running','paused','canceling')) depth,min(next_run_at) filter(where status in ('queued','running','canceling')) oldest,count(*) filter(where status='failed' and coalesce(finished_at,updated_at,0)>=$2-86400) failed from history_jobs where account_id=a.account_id) j where a.owner_user_id=$1 and a.archived_at is null`+page, args...)
	if err != nil {
		return nil, err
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
		for _, a := range rows {
			delete(a, "workerKey")
			delete(a, "leaseOwner")
			delete(a, "leaseExpiresAt")
			if a["label"] == nil {
				a["label"] = ""
			}
		}
	}
	result["accounts"] = rows
	return result, nil
}
