package viewer

import (
	"context"
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"weibogroup/internal/realtime"
)

func (s *Server) registerCollectionWrites() {
	for _, p := range []string{"/api/ui", "/api/v1"} {
		s.route("read-state", "POST", p+"/accounts/{accountId}/groups/{groupId}/read-position", s.markRead)
	}
	for _, p := range []string{"/api/v1/history-jobs", "/api/ui/history/jobs"} {
		s.route("history-control", "POST", p, s.controlHistory)
	}
	for _, p := range []string{"/api/v1/history-jobs", "/api/admin/history/jobs"} {
		s.route("history-control", "POST", p+"/backfill", s.controlHistory)
		for _, action := range []string{"pause", "resume", "cancel", "retry"} {
			s.route("history-control", "POST", p+"/{id}/"+action, s.controlHistory)
		}
	}
	for _, p := range []string{"/api/v1", "/api/admin"} {
		s.route("history-control", "POST", p+"/accounts/{accountId}/groups/{groupId}/profile-sync", s.controlHistory)
	}
}

func readState(ctx context.Context, db queryer, owner, account, group string) (object, error) {
	return row(ctx, db, `select rp.message_id "readMessageId",rp.message_time "readMessageTime",
 case when rp.message_id is null then coalesce(c.message_count,0) else (select count(*) from messages m where `+unreadWhere+`) end "unreadCount",
 (select m.message_id from messages m where `+unreadWhere+` order by `+orderMID+` limit 1) "firstUnreadMessageId"`+groupJoin+`
 left join group_message_counts c on c.account_id=g.account_id and c.group_id=g.group_id
 where a.owner_user_id=$1 and g.account_id=$2 and g.group_id=$3`, owner, account, group)
}

func (s *Server) markRead(r *request) (any, error) {
	a, g := r.PathValue("accountId"), r.PathValue("groupId")
	var state object
	var advanced bool
	err := transaction(r.Context(), s.db, func(tx *sql.Tx) error {
		var found bool
		err := tx.QueryRowContext(r.Context(), `with candidate as (
 select a.owner_user_id,m.account_id,m.group_id,m.message_id,coalesce(m.message_time,0) message_time
 from messages m join accounts a on a.account_id=m.account_id
 where a.owner_user_id=$1 and m.account_id=$2 and m.group_id=$3 and m.message_id=$4 and m.is_deleted=0), advanced as (
 insert into group_read_positions as r(owner_user_id,account_id,group_id,message_id,message_time) select * from candidate
 on conflict(owner_user_id,account_id,group_id) do update set message_id=excluded.message_id,message_time=excluded.message_time
 where (r.message_time,`+midOrder("r.message_id")+`,r.message_id)<(excluded.message_time,`+midOrder("excluded.message_id")+`,excluded.message_id) returning 1)
 select exists(select 1 from candidate),exists(select 1 from advanced)`, r.owner, a, g, r.body["messageId"]).Scan(&found, &advanced)
		if err != nil {
			return err
		}
		if !found {
			return apiError{404, "MESSAGE_NOT_FOUND", "Message not found"}
		}
		state, err = readState(r.Context(), tx, r.owner, a, g)
		if errors.Is(err, sql.ErrNoRows) {
			return apiError{404, "GROUP_NOT_FOUND", "Group not found"}
		}
		return err
	})
	if err == nil && advanced {
		source := "read-position"
		s.emit(realtime.Event{Type: realtime.GroupUpdated, AccountID: a, GroupID: g, Source: &source})
	}
	return state, err
}

const activeHistory = "status in ('queued','running','paused','canceling')"

func (s *Server) controlHistory(r *request) (any, error) {
	var id int64
	action := r.URL.Path[strings.LastIndexByte(r.URL.Path, '/')+1:]
	err := transaction(r.Context(), s.db, func(tx *sql.Tx) error {
		if raw := r.PathValue("id"); raw != "" {
			var err error
			id, err = strconv.ParseInt(raw, 10, 32)
			if err != nil || id < 1 {
				return apiError{404, "HISTORY_JOB_NOT_FOUND", "History job not found"}
			}
			current, err := row(r.Context(), tx, `select j.* from history_jobs j join accounts a using(account_id) where j.id=$1 and a.owner_user_id=$2 for update of j`, id, r.owner)
			if errors.Is(err, sql.ErrNoRows) {
				return apiError{404, "HISTORY_JOB_NOT_FOUND", "History job not found"}
			}
			if err != nil {
				return err
			}
			status := txt(current["status"])
			var update string
			switch action {
			case "pause":
				if status != "queued" && status != "running" {
					return apiError{409, "HISTORY_JOB_NOT_PAUSABLE", "Cannot pause a " + status + " job"}
				}
				update = "status='paused',paused_at=" + epoch + ",lease_owner=null,lease_expires_at=null"
			case "resume":
				if status != "paused" {
					return apiError{409, "HISTORY_JOB_NOT_RESUMABLE", "Cannot resume a " + status + " job"}
				}
				update = "status='queued',started_at=case when started_at is not null and paused_at is not null then started_at+greatest(0," + epoch + "-paused_at) else started_at end,paused_at=null,next_run_at=" + epoch + ",lease_owner=null,lease_expires_at=null"
			case "cancel":
				if status != "queued" && status != "running" && status != "paused" && status != "canceling" {
					return nil
				}
				update = "status=case when status in ('queued','paused') or lease_owner is null then 'canceled' when status='running' then 'canceling' else status end,completion_reason=case when status in ('queued','paused') or lease_owner is null then 'operator' else completion_reason end,finished_at=case when status in ('queued','paused') or lease_owner is null then " + epoch + " else finished_at end,paused_at=case when status='paused' then null else paused_at end"
			case "retry":
				if status != "failed" {
					return apiError{409, "HISTORY_JOB_NOT_RETRYABLE", "Cannot retry a " + status + " job"}
				}
				var existing int64
				err = tx.QueryRowContext(r.Context(), `select id from history_jobs where `+activeHistory+` and case when $1='catchup' and $2::int is not null then session_id=$2 else account_id=$3 and group_id=$4 and job_kind=$1 end order by created_at desc,id desc limit 1`, current["job_kind"], current["session_id"], current["account_id"], current["group_id"]).Scan(&existing)
				if err == nil {
					return apiError{409, "HISTORY_JOB_ALREADY_ACTIVE", "An active replacement job already exists: " + strconv.FormatInt(existing, 10)}
				}
				if !errors.Is(err, sql.ErrNoRows) {
					return err
				}
				err = tx.QueryRowContext(r.Context(), `insert into history_jobs(account_id,group_id,status,job_kind,request_count,requested_pages,interval_seconds,duration_seconds,fetched_count,saved_count,exhausted,cursor_mid,target_mid,session_id,payload_json,next_run_at,attempts,pages_done,retry_of_job_id,created_at,updated_at)
 select account_id,group_id,'queued',job_kind,request_count,requested_pages,interval_seconds,duration_seconds,fetched_count,saved_count,0,cursor_mid,target_mid,session_id,payload_json,`+epoch+`,0,pages_done,id,`+epoch+`,`+epoch+` from history_jobs where id=$1 on conflict do nothing returning id`, id).Scan(&id)
				if errors.Is(err, sql.ErrNoRows) {
					return apiError{409, "HISTORY_JOB_RETRY_CONFLICT", "A replacement job was created concurrently"}
				}
				return err
			}
			_, err = tx.ExecContext(r.Context(), "update history_jobs set "+update+",updated_at="+epoch+" where id=$1", id)
			return err
		}
		a, g := txt(r.body["accountId"]), txt(r.body["groupId"])
		kind, count, pages, interval, duration := "manual", bodyInteger(r.body["count"], 20), bodyInteger(r.body["pages"], 1), 6, 0
		var payload any
		if action == "backfill" {
			kind, pages, interval, duration = "backfill", 0, bodyInteger(r.body["intervalSeconds"], 6), bodyInteger(r.body["durationMinutes"], 0)*60
		}
		if action == "profile-sync" {
			a, g, kind, count, pages, interval = r.PathValue("accountId"), r.PathValue("groupId"), "profile-sync", 0, 1, 86400
			payload = `{"intervalSeconds":86400}`
		}
		// Lock the resource across admission and deduplication; the legacy partial
		// unique index also arbitrates concurrently running TS producers.
		var owned string
		err := tx.QueryRowContext(r.Context(), `select g.group_id from groups g join accounts a using(account_id) where a.owner_user_id=$1 and g.account_id=$2 and g.group_id=$3 for update of g`, r.owner, a, g).Scan(&owned)
		if errors.Is(err, sql.ErrNoRows) {
			return apiError{404, "GROUP_NOT_FOUND", "Group not found"}
		}
		if err != nil {
			return err
		}
		err = tx.QueryRowContext(r.Context(), `select id from history_jobs where account_id=$1 and group_id=$2 and job_kind=$3 and `+activeHistory+` order by created_at desc,id desc limit 1`, a, g, kind).Scan(&id)
		if err == nil {
			if kind == "profile-sync" {
				_, err = tx.ExecContext(r.Context(), `update history_jobs set status='queued',started_at=case when status='paused' and started_at is not null and paused_at is not null then started_at+greatest(0,`+epoch+`-paused_at) else started_at end,paused_at=null,next_run_at=`+epoch+`,updated_at=`+epoch+` where id=$1 and status in ('queued','paused')`, id)
			}
			return err
		}
		if !errors.Is(err, sql.ErrNoRows) {
			return err
		}
		cursor := `coalesce((select session_oldest from crawl_sessions where account_id=$1 and group_id=$2 and session_newest<>'0' and session_oldest<>'0' order by ` + midOrder("session_oldest") + `,id limit 1),'0')`
		if kind == "profile-sync" {
			cursor = "null"
		}
		err = tx.QueryRowContext(r.Context(), `insert into history_jobs(account_id,group_id,status,job_kind,request_count,requested_pages,interval_seconds,duration_seconds,cursor_mid,payload_json,next_run_at,created_at,updated_at)
 values($1,$2,'queued',$3,$4,$5,$6,$7,`+cursor+`,$8::jsonb,case when $3='profile-sync' then 0 else `+epoch+` end,`+epoch+`,`+epoch+`) on conflict do nothing returning id`, a, g, kind, count, pages, interval, duration, payload).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			return tx.QueryRowContext(r.Context(), `select id from history_jobs where account_id=$1 and group_id=$2 and job_kind=$3 and `+activeHistory+` order by created_at desc,id desc limit 1`, a, g, kind).Scan(&id)
		}
		return err
	})
	if err != nil {
		return nil, err
	}
	r.SetPathValue("id", strconv.FormatInt(id, 10))
	// Reuse the read projection without treating the POST collection path as a list.
	copy := *r.Request
	u := *r.URL
	if strings.HasPrefix(u.Path, "/api/v1/") {
		u.Path = "/api/v1/history-jobs/" + strconv.FormatInt(id, 10)
	} else {
		u.Path = "/api/ui/history/jobs/" + strconv.FormatInt(id, 10)
	}
	copy.URL = &u
	read := *r
	read.Request = &copy
	result, err := s.history(&read)
	if err == nil && !strings.HasPrefix(r.URL.Path, "/api/v1/") {
		result.(object)["ok"] = true
	}
	if err == nil {
		s.publishHistory(r, id)
	}
	return result, err
}

func bodyInteger(v any, fallback int) int {
	if n, ok := v.(float64); ok {
		return int(n)
	}
	return fallback
}
