package viewer

import (
	"encoding/base64"
	"encoding/json"
	"math"
	"strconv"
	"strings"

	"golang.org/x/text/cases"
	"golang.org/x/text/language"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
)

type envelope struct {
	Version  float64 `json:"version"`
	Resource string  `json:"resource,omitempty"`
	Filter   string  `json:"filterKey"`
	Position any     `json:"position"`
}

func encode(v any) string { return base64.RawURLEncoding.EncodeToString(jsonBytes(v)) }
func unpack(raw string) (envelope, object, bool) {
	var e envelope
	b, err := base64.RawURLEncoding.DecodeString(raw)
	if err != nil || json.Unmarshal(b, &e) != nil {
		return e, nil, false
	}
	p, ok := e.Position.(map[string]any)
	return e, p, ok
}

func cursorInt(v any) bool {
	n, ok := v.(float64)
	return ok && n == math.Trunc(n) && n >= math.MinInt32 && n <= math.MaxInt32
}

func resourceCursor(raw, kind, key string) (object, error) {
	if raw == "" {
		return nil, nil
	}
	e, p, ok := unpack(raw)
	order, hasOrder := p["displayOrder"]
	if ok && e.Version == 1 && e.Resource == kind && e.Filter == key && hasOrder && (order == nil || cursorInt(order)) && txt(p["accountId"]) != "" {
		if kind == "accounts" {
			return p, nil
		}
		_, name := p["name"].(string)
		if name && txt(p["groupId"]) != "" {
			return p, nil
		}
	}
	msg := "cursor is not a valid account-page cursor"
	if kind == "groups" {
		msg = "cursor is not a valid group-page cursor for these filters"
	}
	return nil, apiError{400, "INVALID_CURSOR", msg}
}

func (s *Server) accounts(r *request) (any, error) {
	p, err := resourceCursor(r.q.Get("cursor"), "accounts", "all")
	if err != nil {
		return nil, err
	}
	limit := r.num("limit", 100)
	rows, err := s.rows(r.Context(), `select a.account_id "accountId",a.label,a.uid,a.screen_name "screenName",a.avatar_url "avatarUrl",a.enabled<>0 enabled,
 a.archived_at "archivedAt",a.display_order "displayOrder",(select count(*) from groups g where g.account_id=a.account_id) "groupCount",
 coalesce((select sum(c.message_count) from group_message_counts c where c.account_id=a.account_id),0) "messageCount" from accounts a
 where a.owner_user_id=$1 and a.archived_at is null and ($2::text is null or (coalesce(a.display_order,2147483647),a.account_id)>(coalesce($3::int,2147483647),$2))
 order by a.display_order nulls last,a.account_id limit $4`, r.owner, p["accountId"], p["displayOrder"], limit+1)
	if err != nil {
		return nil, err
	}
	var next any
	if len(rows) > limit {
		rows = rows[:limit]
		last := rows[limit-1]
		pos := struct {
			Order any `json:"displayOrder"`
			ID    any `json:"accountId"`
		}{last["displayOrder"], last["accountId"]}
		next = encode(envelope{1, "accounts", "all", pos})
	}
	return object{"accounts": rows, "nextCursor": next}, nil
}

func midOrder(expr string) string {
	return strings.ReplaceAll(models.MessageIDOrder, "m.message_id", expr)
}

const groupJoin = ` from groups g join accounts a on a.account_id=g.account_id left join group_read_positions rp on rp.owner_user_id=a.owner_user_id and rp.account_id=g.account_id and rp.group_id=g.group_id `

var unreadWhere = `m.account_id=g.account_id and m.group_id=g.group_id and m.is_deleted=0 and (coalesce(m.message_time,0),` + models.MessageIDOrder + `,m.message_id)>(coalesce(rp.message_time,-1),` + midOrder("rp.message_id") + `,rp.message_id)`

const orderMID = `coalesce(m.message_time,0),` + models.MessageIDOrder + `,m.message_id`

func like(s string) string {
	return "%" + strings.NewReplacer(`\`, `\\`, "%", "\\%", "_", "\\_").Replace(jsvalue.Trim(s)) + "%"
}

func (s *Server) groupList(r *request) (any, error) {
	account, q := r.q.Get("accountId"), r.q.Get("q")
	bind := []any{opt(account)}
	if r.q.Has("q") {
		bind = append(bind, cases.Lower(language.Und).String(jsvalue.Trim(q)))
	}
	key := string(jsonBytes(bind))
	p, err := resourceCursor(r.q.Get("cursor"), "groups", key)
	if err != nil {
		return nil, err
	}
	limit := r.num("limit", 200)
	rows, err := s.rows(r.Context(), `select g.account_id "accountId",g.group_id "groupId",g.name,g.tracked=1 tracked,g.display_order "displayOrder",coalesce(c.message_count,0) "messageCount",
 (select min(m.message_time) from messages m where m.account_id=g.account_id and m.group_id=g.group_id and m.is_deleted=0) "firstMessageTime",
 (select max(m.message_time) from messages m where m.account_id=g.account_id and m.group_id=g.group_id and m.is_deleted=0) "lastMessageTime",
 cs.session_newest "newestMid",cs.session_oldest "oldestMid",coalesce(g.last_poll_at,cs.last_poll_at) "lastPollAt",cs.gap_filled_at "gapFilledAt",
 coalesce(g.tracked=1 and coalesce(g.last_poll_at,cs.last_poll_at)>0 and floor(extract(epoch from now()))-coalesce(g.last_poll_at,cs.last_poll_at)<=$9,false) active,
 gaps.n "openGapCount",gaps.n>0 "hasOpenGap",rp.message_id "readMessageId",rp.message_time "readMessageTime",
 case when rp.message_id is null then coalesce(c.message_count,0) else (select count(*) from messages m where `+unreadWhere+`) end "unreadCount",
 (select m.message_id from messages m where `+unreadWhere+` order by `+orderMID+` limit 1) "firstUnreadMessageId"`+groupJoin+`
 left join group_message_counts c on c.account_id=g.account_id and c.group_id=g.group_id
 left join lateral(select * from crawl_sessions s where s.account_id=g.account_id and s.group_id=g.group_id order by id desc limit 1) cs on true
 cross join lateral(select count(*) n from(select gap_filled_at from crawl_sessions s where s.account_id=g.account_id and s.group_id=g.group_id and session_newest<>'0' and session_oldest<>'0' order by id offset 1) x where gap_filled_at is null) gaps
 where a.owner_user_id=$1 and ($2::text is null or g.account_id=$2) and g.name ilike $3 and ($4::text is null or
 (g.account_id,coalesce(g.display_order,2147483647),g.name,g.group_id)>($4,coalesce($5::int,2147483647),$6,$7))
 order by g.account_id,g.display_order nulls last,g.name,g.group_id limit $8`, r.owner, opt(account), like(q), p["accountId"], p["displayOrder"], p["name"], p["groupId"], limit+1, math.Max(60, math.Ceil(s.cfg.PollIntervalMS*3/1000)))
	if err != nil {
		return nil, err
	}
	var next any
	if len(rows) > limit {
		rows = rows[:limit]
		v := rows[limit-1]
		pos := struct {
			Account any `json:"accountId"`
			Order   any `json:"displayOrder"`
			Name    any `json:"name"`
			Group   any `json:"groupId"`
		}{v["accountId"], v["displayOrder"], v["name"], v["groupId"]}
		next = encode(envelope{1, "groups", key, pos})
	}
	return object{"groups": rows, "nextCursor": next}, nil
}

func scope(account, group string) error {
	if account == "" && group != "" {
		return apiError{400, "ACCOUNT_ID_REQUIRED", "accountId is required when groupId is provided"}
	}
	return nil
}

const profileFields = `
 p.uid,p.screen_name "screenName",p.gender,p.birthday,p.location,p.education,
 p.work_experience "workExperience",p.sunshine_credit "sunshineCredit",
 p.registered_at "registeredAt",p.statuses_count "statusesCount",p.friends_count "friendsCount",
 p.followers_count "followersCount",p.description,p.profile_url "profileUrl",
 p.avatar_url "avatarUrl",p.avatar_hd_url "avatarHdUrl",p.weibo_level "weiboLevel",
 p.member_level "memberLevel",p.verified,p.verified_type "verifiedType",
 p.verified_reason "verifiedReason",p.scraped_at "scrapedAt",p.updated_at "updatedAt"`

func (s *Server) users(r *request) (any, error) {
	const profileScope = ` from user_profiles p where exists(select 1 from group_members gm join accounts a on a.account_id=gm.account_id where a.owner_user_id=$1 and gm.uid=p.uid)`
	if uid := r.PathValue("uid"); uid != "" {
		rows, err := s.rows(r.Context(), "select "+profileFields+profileScope+" and p.uid=$2", r.owner, uid)
		if err != nil {
			return nil, err
		}
		if len(rows) == 0 {
			return nil, apiError{404, "USER_NOT_FOUND", "User not found"}
		}
		return object{"user": rows[0]}, nil
	}
	if r.Method == "POST" {
		uids := r.body["uids"].([]any)
		rows, err := s.rows(r.Context(), "select "+profileFields+profileScope+" and p.uid in(select jsonb_array_elements_text($2::jsonb))", r.owner, string(jsonBytes(uids)))
		if err != nil {
			return nil, err
		}
		by := map[string]object{}
		for _, v := range rows {
			by[txt(v["uid"])] = v
		}
		found := []object{}
		missing := []any{}
		for _, id := range uids {
			if v, ok := by[txt(id)]; ok {
				found = append(found, v)
			} else {
				missing = append(missing, id)
			}
		}
		return object{"users": found, "missingUids": missing}, nil
	}
	account, group := r.q.Get("accountId"), r.q.Get("groupId")
	kind := "users"
	if r.PathValue("groupId") != "" {
		account, group = r.PathValue("accountId"), r.PathValue("groupId")
		kind = "members"
	}
	if err := scope(account, group); err != nil {
		return nil, err
	}
	from := ` from user_profiles p join (select gm.uid,max(gm.last_seen_at) seen from group_members gm join accounts a on a.account_id=gm.account_id where a.owner_user_id=$1 and ($2::text is null or gm.account_id=$2) and ($3::text is null or gm.group_id=$3) group by gm.uid) m on m.uid=p.uid where (p.uid ilike $4 or p.screen_name ilike $4)`
	args := []any{r.owner, opt(account), opt(group), like(r.q.Get("q"))}
	var count int
	if err := s.db.QueryRowContext(r.Context(), "select count(*)"+from, args...).Scan(&count); err != nil {
		return nil, err
	}
	rows, err := s.rows(r.Context(), "select "+profileFields+from+" order by m.seen desc,p.updated_at desc,p.uid desc limit $5 offset $6", append(args, r.num("limit", 200), r.num("offset", 0))...)
	return object{kind: rows, "total": count}, err
}

const jobFields = `
 j.id,j.account_id "accountId",j.group_id "groupId",j.status,j.job_kind "jobKind",
 j.request_count "requestCount",j.requested_pages "requestedPages",
 j.interval_seconds "intervalSeconds",j.duration_seconds "durationSeconds",
 j.fetched_count "fetchedCount",j.saved_count "savedCount",j.exhausted<>0 exhausted,
 j.cursor_mid "cursorMid",j.target_mid "targetMid",
 j.next_run_at "nextRunAt",j.attempts,j.pages_done "pagesDone",
 j.completion_reason "completionReason",j.paused_at "pausedAt",j.retry_of_job_id "retryOfJobId",
 j.created_at "createdAt",j.started_at "startedAt",j.finished_at "finishedAt",
 j.updated_at "updatedAt"`

func (s *Server) history(r *request) (any, error) {
	fields := jobFields
	external := strings.HasPrefix(r.URL.Path, "/api/v1/")
	if external {
		fields += `,case when j.completion_reason='source-exhausted' then 'HISTORY_SOURCE_EXHAUSTED'
         when j.status='failed' then 'HISTORY_JOB_FAILED' end "errorCode"`
	} else {
		fields += `,j.session_id "sessionId",j.payload_json "payloadJson",j.error,
        j.lease_owner "leaseOwner",j.lease_expires_at "leaseExpiresAt",j.claim_generation "claimGeneration"`
	}
	base := "select " + fields + " from history_jobs j join accounts a on a.account_id=j.account_id where a.owner_user_id=$1"
	args := []any{r.owner}
	notFound := apiError{404, "HISTORY_JOB_NOT_FOUND", "History job not found"}
	if r.URL.Path == "/api/v1/history-jobs" {
		a, g := r.q.Get("accountId"), r.q.Get("groupId")
		if g != "" && a == "" {
			return nil, apiError{400, "ACCOUNT_REQUIRED", "accountId is required with groupId"}
		}
		if a != "" {
			var ok bool
			err := s.db.QueryRowContext(r.Context(), "select exists(select 1 from accounts where owner_user_id=$1 and account_id=$2)", r.owner, a).Scan(&ok)
			if err != nil {
				return nil, err
			}
			if !ok {
				return nil, apiError{404, "ACCOUNT_NOT_FOUND", "Account not found"}
			}
		}
		if g != "" {
			ok, err := s.hasGroup(r, a, g)
			if err != nil {
				return nil, err
			}
			if !ok {
				return nil, apiError{404, "GROUP_NOT_FOUND", "Group not found"}
			}
		}
		limit, offset := r.num("limit", 20), r.num("offset", 0)
		rows, err := s.rows(r.Context(), base+" and ($2::text is null or j.account_id=$2) and ($3::text is null or j.group_id=$3) and ($4::text is null or j.job_kind=$4) and ($5::text is null or $5='all' or j.status=$5) order by j.created_at desc,j.id desc limit $6 offset $7", r.owner, opt(a), opt(g), opt(r.q.Get("jobKind")), opt(r.q.Get("status")), limit+1, offset)
		if err != nil {
			return nil, err
		}
		var next any
		more := len(rows) > limit
		if more {
			rows = rows[:limit]
			if offset+limit <= 10000 {
				next = offset + limit
			}
		}
		return object{"jobs": rows, "pagination": object{"truncated": more, "nextOffset": next}}, nil
	}
	if id := r.PathValue("id"); id != "" {
		n, err := strconv.ParseInt(id, 10, 32)
		if err != nil || n < 1 {
			return nil, notFound
		}
		base += " and j.id=$2"
		args = append(args, n)
	} else {
		a, g := r.q.Get("accountId"), r.q.Get("groupId")
		exists, err := s.hasGroup(r, a, g)
		if err != nil {
			return nil, err
		}
		if !exists {
			return nil, apiError{404, "GROUP_NOT_FOUND", "Group not found"}
		}
		base += " and j.account_id=$2 and j.group_id=$3 and j.status in ('queued','running','paused','canceling') order by j.created_at desc,j.id desc limit 1"
		args = append(args, a, g)
	}
	rows, err := s.rows(r.Context(), base, args...)
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		if r.PathValue("id") != "" {
			return nil, notFound
		}
		return object{"job": nil}, nil
	}
	for k, v := range rows[0] {
		if v == nil && !external {
			delete(rows[0], k)
		}
	}
	return object{"job": rows[0]}, nil
}

func (s *Server) hasGroup(r *request, account, group string) (bool, error) {
	var exists bool
	err := s.db.QueryRowContext(r.Context(), `select exists(select 1 from groups g join accounts a on a.account_id=g.account_id where a.owner_user_id=$1 and g.account_id=$2 and g.group_id=$3)`, r.owner, account, group).Scan(&exists)
	return exists, err
}
