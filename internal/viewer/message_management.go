package viewer

import (
	"database/sql"
	"strings"
)

func (s *Server) registerMessageManagement() {
	s.route("message-management", "DELETE", "/api/admin/accounts/{accountId}/messages", s.manageMessages)
	s.route("message-management", "GET", "/api/admin/messages/trash", s.manageMessages)
	s.route("message-management", "POST", "/api/admin/messages/trash/restore", s.manageMessages)
	s.route("message-management", "POST", "/api/admin/messages/trash/purge", s.manageMessages)
	s.route("history-control", "GET", "/api/admin/history-jobs", s.adminHistory)
}
func (s *Server) manageMessages(r *request) (any, error) {
	account, group := r.q.Get("accountId"), r.q.Get("groupId")
	args := bindings{r.owner}
	where := "m.is_deleted=1 and exists(select 1 from accounts a where a.account_id=m.account_id and a.owner_user_id=$1)"
	if r.Method == "DELETE" {
		res, err := s.db.ExecContext(r.Context(), `update messages m set is_deleted=1,deleted_at=coalesce(deleted_at,`+epoch+`),updated_at=`+epoch+` where account_id=$1 and ($2::text is null or group_id=$2) and is_deleted=0 and exists(select 1 from accounts a where a.account_id=m.account_id and a.owner_user_id=$3)`, r.PathValue("accountId"), opt(group), r.owner)
		if err != nil {
			return nil, err
		}
		n, err := res.RowsAffected()
		return object{"ok": true, "deleted": n}, err
	}
	if r.Method == "POST" {
		keys, _ := r.body["keys"].([]any)
		account, group = txt(r.body["accountId"]), txt(r.body["groupId"])
		if len(keys) > 0 {
			if r.body["accountId"] != nil || r.body["groupId"] != nil {
				return nil, apiError{400, "AMBIGUOUS_TRASH_TARGET", "provide keys or an account scope, not both"}
			}
			where += ` and exists(select 1 from jsonb_to_recordset(` + args.add(string(jsonBytes(keys))) + `::jsonb) k("accountId" text,"groupId" text,"messageId" text) where (m.account_id,m.group_id,m.message_id)=(k."accountId",k."groupId",k."messageId"))`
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
	if account != "" {
		where += " and m.account_id=" + args.add(account)
	}
	if group != "" {
		where += " and m.group_id=" + args.add(group)
	}
	if r.Method == "GET" {
		var total int
		if err := s.db.QueryRowContext(r.Context(), "select count(*) from messages m where "+where, args...).Scan(&total); err != nil {
			return nil, err
		}
		rows, err := s.rows(r.Context(), "select "+messageFields+`,m.deleted_at "deletedAt"`+messageFrom+" left join groups g on g.account_id=m.account_id and g.group_id=m.group_id where "+where+" order by m.deleted_at desc nulls last,coalesce(m.message_time,0) desc,"+midOrder("m.message_id")+" desc,m.message_id desc,m.account_id desc,m.group_id desc limit "+args.add(r.num("limit", 50))+" offset "+args.add(r.num("offset", 0)), args...)
		if err != nil {
			return nil, err
		}
		r.includeDeleted = true
		if err = s.hydrate(r, rows, true); err != nil {
			return nil, err
		}
		return object{"messages": rows, "total": total}, nil
	}
	if strings.HasSuffix(r.URL.Path, "/restore") {
		res, err := s.db.ExecContext(r.Context(), "update messages m set is_deleted=0,deleted_at=null,updated_at="+epoch+" where "+where, args...)
		if err != nil {
			return nil, err
		}
		n, err := res.RowsAffected()
		return object{"ok": true, "restored": n}, err
	}
	var deleted, assets int
	err := transaction(r.Context(), s.db, func(tx *sql.Tx) error {
		return tx.QueryRowContext(r.Context(), `with targets as materialized(select m.account_id,m.group_id,m.message_id from messages m where `+where+` for update), removed_assets as(delete from message_assets a using targets t where (a.account_id,a.group_id,a.message_id)=(t.account_id,t.group_id,t.message_id) returning 1), removed_messages as(delete from messages m using targets t where (m.account_id,m.group_id,m.message_id)=(t.account_id,t.group_id,t.message_id) and (select count(*) from removed_assets)>=0 returning 1) select (select count(*) from removed_messages),(select count(*) from removed_assets)`, args...).Scan(&deleted, &assets)
	})
	return object{"ok": true, "deleted": object{"messages": deleted, "assets": assets}}, err
}
func (s *Server) adminHistory(r *request) (any, error) {
	args := bindings{r.owner}
	where := "a.owner_user_id=$1"
	if a := r.q.Get("accountId"); a != "" {
		where += " and j.account_id=" + args.add(a)
	}
	if status := r.q.Get("status"); status != "" && status != "all" {
		where += " and j.status=" + args.add(status)
	}
	var total int
	if err := s.db.QueryRowContext(r.Context(), "select count(*) from history_jobs j join accounts a using(account_id) where "+where, args...).Scan(&total); err != nil {
		return nil, err
	}
	rows, err := s.rows(r.Context(), "select "+jobFields+`,j.session_id "sessionId",j.payload_json "payloadJson",j.error,j.lease_owner "leaseOwner",j.lease_expires_at "leaseExpiresAt",j.claim_generation "claimGeneration",g.name "groupName",coalesce(a.screen_name,a.label,j.account_id) "accountLabel",coalesce(`+epoch+`-h.last_beat_at<=90,false) "workerOnline",case when not coalesce(`+epoch+`-h.last_beat_at<=90,false) and j.status in ('running','canceling') then 'paused' else j.status end "runtimeStatus" from history_jobs j join accounts a using(account_id) left join groups g on g.account_id=j.account_id and g.group_id=j.group_id left join worker_heartbeats h on h.worker_key=coalesce(nullif(a.config_id,''),a.account_id) where `+where+" order by j.created_at desc,j.id desc limit "+args.add(r.num("limit", 50))+" offset "+args.add(r.num("offset", 0)), args...)
	for _, row := range rows {
		for k, v := range row {
			if v == nil {
				delete(row, k)
			}
		}
	}
	return object{"jobs": rows, "total": total}, err
}
