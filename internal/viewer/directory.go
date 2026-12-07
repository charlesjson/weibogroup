package viewer

import (
	"encoding/base64"
	"encoding/json"
	"math"
	"strconv"
	"strings"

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
	type accountRow struct {
		AccountID    string  `gorm:"column:account_id"`
		Label        *string `gorm:"column:label"`
		UID          *string `gorm:"column:uid"`
		ScreenName   *string `gorm:"column:screen_name"`
		AvatarURL    *string `gorm:"column:avatar_url"`
		Enabled      bool    `gorm:"column:enabled"`
		ArchivedAt   *int64  `gorm:"column:archived_at"`
		DisplayOrder *int    `gorm:"column:display_order"`
		GroupCount   int64   `gorm:"column:group_count"`
		MessageCount int64   `gorm:"column:message_count"`
	}
	q := s.gdb(r.Context()).
		Table("accounts AS a").
		Where("a.owner_user_id = ? AND a.archived_at IS NULL", r.owner)
	if p != nil {
		q = q.Where("(COALESCE(a.display_order, 2147483647), a.account_id) > (COALESCE(?::int, 2147483647), ?)", p["displayOrder"], p["accountId"])
	}
	var scanned []accountRow
	err = q.Select(`a.account_id, a.label, a.uid, a.screen_name, a.avatar_url, a.enabled <> 0 AS enabled,
		a.archived_at, a.display_order,
		(SELECT COUNT(*) FROM groups g WHERE g.account_id = a.account_id) AS group_count,
		COALESCE((SELECT SUM(c.message_count) FROM group_message_counts c WHERE c.account_id = a.account_id), 0) AS message_count`).
		Order("a.display_order NULLS LAST, a.account_id").
		Limit(limit + 1).
		Scan(&scanned).Error
	if err != nil {
		return nil, err
	}
	rows := make([]object, 0, len(scanned))
	for _, a := range scanned {
		rows = append(rows, object{
			"accountId":    a.AccountID,
			"label":        a.Label,
			"uid":          a.UID,
			"screenName":   a.ScreenName,
			"avatarUrl":    a.AvatarURL,
			"enabled":      a.Enabled,
			"archivedAt":   a.ArchivedAt,
			"displayOrder": a.DisplayOrder,
			"groupCount":   a.GroupCount,
			"messageCount": a.MessageCount,
		})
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

var unreadWhere = `m.account_id=g.account_id and m.group_id=g.group_id and m.is_deleted=0 and (coalesce(m.message_time,0),` + models.MessageIDOrder + `,m.message_id)>(coalesce(rp.message_time,-1),` + models.MessageIDOrderFor("rp.message_id") + `,rp.message_id)`
var unreadCountPosWhere = `m.account_id=g.account_id and m.group_id=g.group_id and m.is_deleted=0 and m.message_time>=rp.message_time and (coalesce(m.message_time,0),` + models.MessageIDOrder + `,m.message_id)>(coalesce(rp.message_time,-1),` + models.MessageIDOrderFor("rp.message_id") + `,rp.message_id)`

const orderMID = `coalesce(m.message_time,0),` + models.MessageIDOrder + `,m.message_id`

var firstUnreadExpr = `CASE WHEN rp.message_id IS NULL THEN (SELECT m.message_id FROM messages m WHERE m.account_id=g.account_id and m.group_id=g.group_id and m.is_deleted=0 ORDER BY ` + orderMID + ` LIMIT 1) WHEN rp.message_time > 0 THEN (SELECT m.message_id FROM messages m WHERE ` + unreadCountPosWhere + ` ORDER BY ` + orderMID + ` LIMIT 1) ELSE (SELECT m.message_id FROM messages m WHERE ` + unreadWhere + ` ORDER BY ` + orderMID + ` LIMIT 1) END`

func like(s string) string {
	return "%" + strings.NewReplacer(`\`, `\\`, "%", "\\%", "_", "\\_").Replace(jsvalue.Trim(s)) + "%"
}

func (s *Server) groupList(r *request) (any, error) {
	account, q := r.q.Get("accountId"), r.q.Get("q")
	bind := []any{opt(account)}
	if r.q.Has("q") {
		bind = append(bind, jsvalue.Lower(jsvalue.Trim(q)))
	}
	key := string(jsonBytes(bind))
	p, err := resourceCursor(r.q.Get("cursor"), "groups", key)
	if err != nil {
		return nil, err
	}
	limit := r.num("limit", 200)
	type groupRow struct {
		AccountID            string  `gorm:"column:account_id"`
		GroupID              string  `gorm:"column:group_id"`
		Name                 string  `gorm:"column:name"`
		AvatarURL            *string `gorm:"column:avatar_url"`
		Tracked              bool    `gorm:"column:tracked"`
		DisplayOrder         *int    `gorm:"column:display_order"`
		MessageCount         int64   `gorm:"column:message_count"`
		FirstMessageTime     *int64  `gorm:"column:first_message_time"`
		LastMessageTime      *int64  `gorm:"column:last_message_time"`
		NewestMid            *string `gorm:"column:newest_mid"`
		OldestMid            *string `gorm:"column:oldest_mid"`
		LastPollAt           *int64  `gorm:"column:last_poll_at"`
		GapFilledAt          *int64  `gorm:"column:gap_filled_at"`
		Active               bool    `gorm:"column:active"`
		OpenGapCount         int64   `gorm:"column:open_gap_count"`
		HasOpenGap           bool    `gorm:"column:has_open_gap"`
		ReadMessageID        *string `gorm:"column:read_message_id"`
		ReadMessageTime      *int64  `gorm:"column:read_message_time"`
		UnreadCount          int64   `gorm:"column:unread_count"`
		FirstUnreadMessageID *string `gorm:"column:first_unread_message_id"`
	}
	db := s.gdb(r.Context())
	activeWindow := math.Max(60, math.Ceil(s.cfg.PollIntervalMS*3/1000))
	query := db.Table("groups AS g").
		Joins("JOIN accounts AS a ON a.account_id = g.account_id").
		Joins("LEFT JOIN group_read_positions AS rp ON rp.owner_user_id = a.owner_user_id AND rp.account_id = g.account_id AND rp.group_id = g.group_id").
		Joins("LEFT JOIN group_message_counts AS c ON c.account_id = g.account_id AND c.group_id = g.group_id").
		Joins("LEFT JOIN LATERAL (SELECT * FROM crawl_sessions cs2 WHERE cs2.account_id = g.account_id AND cs2.group_id = g.group_id ORDER BY id DESC LIMIT 1) AS cs ON true").
		Joins("CROSS JOIN LATERAL (SELECT COUNT(*) AS n FROM (SELECT gap_filled_at FROM crawl_sessions cs3 WHERE cs3.account_id = g.account_id AND cs3.group_id = g.group_id AND session_newest <> '0' AND session_oldest <> '0' ORDER BY id OFFSET 1) x WHERE gap_filled_at IS NULL) AS gaps").
		Where("a.owner_user_id = ?", r.owner)
	if jsvalue.Trim(q) != "" {
		query = query.Where("g.name ILIKE ?", like(q))
	}
	if account != "" {
		query = query.Where("g.account_id = ?", account)
	}
	if p != nil {
		query = query.Where("(g.account_id, COALESCE(g.display_order, 2147483647), g.name, g.group_id) > (?, COALESCE(?::int, 2147483647), ?, ?)", p["accountId"], p["displayOrder"], p["name"], p["groupId"])
	}
	var scanned []groupRow
	err = query.Select(`g.account_id, g.group_id, g.name,
		NULLIF(COALESCE(
			NULLIF(g.raw_json->>'round_avatar_large',''),
			NULLIF(g.raw_json->>'round_avatar',''),
			NULLIF(g.raw_json->>'avatar_large',''),
			NULLIF(g.raw_json->>'avatar',''),
			NULLIF(g.raw_json->>'round_profile_image_url',''),
			NULLIF(g.raw_json->>'profile_image_url',''),
			NULLIF(g.raw_json->>'round_avatar_s',''),
			NULLIF(g.raw_json->>'avatar_s','')
		), '') AS avatar_url,
		g.tracked = 1 AS tracked, g.display_order,
		COALESCE(c.message_count, 0) AS message_count,
		(SELECT MIN(m.message_time) FROM messages m WHERE m.account_id = g.account_id AND m.group_id = g.group_id AND m.is_deleted = 0) AS first_message_time,
		(SELECT MAX(m.message_time) FROM messages m WHERE m.account_id = g.account_id AND m.group_id = g.group_id AND m.is_deleted = 0) AS last_message_time,
		cs.session_newest AS newest_mid, cs.session_oldest AS oldest_mid,
		COALESCE(g.last_poll_at, cs.last_poll_at) AS last_poll_at, cs.gap_filled_at,
		COALESCE(g.tracked = 1 AND COALESCE(g.last_poll_at, cs.last_poll_at) > 0 AND FLOOR(EXTRACT(EPOCH FROM NOW())) - COALESCE(g.last_poll_at, cs.last_poll_at) <= ?, false) AS active,
		gaps.n AS open_gap_count, gaps.n > 0 AS has_open_gap,
		rp.message_id AS read_message_id, rp.message_time AS read_message_time,
		CASE WHEN rp.message_id IS NULL THEN COALESCE(c.message_count, 0) WHEN rp.message_time > 0 THEN (SELECT COUNT(*) FROM messages m WHERE `+unreadCountPosWhere+`) ELSE (SELECT COUNT(*) FROM messages m WHERE `+unreadWhere+`) END AS unread_count,
		`+firstUnreadExpr+` AS first_unread_message_id`, activeWindow).
		Order("g.account_id, g.display_order NULLS LAST, g.name, g.group_id").
		Limit(limit + 1).
		Scan(&scanned).Error
	if err != nil {
		return nil, err
	}
	rows := make([]object, 0, len(scanned))
	for _, g := range scanned {
		rows = append(rows, object{
			"accountId":            g.AccountID,
			"groupId":              g.GroupID,
			"name":                 g.Name,
			"avatarUrl":            g.AvatarURL,
			"tracked":              g.Tracked,
			"displayOrder":         g.DisplayOrder,
			"messageCount":         g.MessageCount,
			"firstMessageTime":     g.FirstMessageTime,
			"lastMessageTime":      g.LastMessageTime,
			"newestMid":            g.NewestMid,
			"oldestMid":            g.OldestMid,
			"lastPollAt":           g.LastPollAt,
			"gapFilledAt":          g.GapFilledAt,
			"active":               g.Active,
			"openGapCount":         g.OpenGapCount,
			"hasOpenGap":           g.HasOpenGap,
			"readMessageId":        g.ReadMessageID,
			"readMessageTime":      g.ReadMessageTime,
			"unreadCount":          g.UnreadCount,
			"firstUnreadMessageId": g.FirstUnreadMessageID,
		})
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

type userProfileRow struct {
	UID            string  `gorm:"column:uid"`
	ScreenName     *string `gorm:"column:screen_name"`
	Gender         *string `gorm:"column:gender"`
	Birthday       *string `gorm:"column:birthday"`
	Location       *string `gorm:"column:location"`
	Education      *string `gorm:"column:education"`
	WorkExperience *string `gorm:"column:work_experience"`
	SunshineCredit *string `gorm:"column:sunshine_credit"`
	RegisteredAt   *string `gorm:"column:registered_at"`
	StatusesCount  *int    `gorm:"column:statuses_count"`
	FriendsCount   *int    `gorm:"column:friends_count"`
	FollowersCount *int    `gorm:"column:followers_count"`
	Description    *string `gorm:"column:description"`
	ProfileURL     *string `gorm:"column:profile_url"`
	AvatarURL      *string `gorm:"column:avatar_url"`
	AvatarHDURL    *string `gorm:"column:avatar_hd_url"`
	WeiboLevel     *int    `gorm:"column:weibo_level"`
	MemberLevel    *int    `gorm:"column:member_level"`
	Verified       int     `gorm:"column:verified"`
	VerifiedType   *int    `gorm:"column:verified_type"`
	VerifiedReason *string `gorm:"column:verified_reason"`
	ScrapedAt      int64   `gorm:"column:scraped_at"`
	UpdatedAt      int64   `gorm:"column:updated_at"`
}

func profileObject(p userProfileRow) object {
	return object{
		"uid":            p.UID,
		"screenName":     p.ScreenName,
		"gender":         p.Gender,
		"birthday":       p.Birthday,
		"location":       p.Location,
		"education":      p.Education,
		"workExperience": p.WorkExperience,
		"sunshineCredit": p.SunshineCredit,
		"registeredAt":   p.RegisteredAt,
		"statusesCount":  p.StatusesCount,
		"friendsCount":   p.FriendsCount,
		"followersCount": p.FollowersCount,
		"description":    p.Description,
		"profileUrl":     p.ProfileURL,
		"avatarUrl":      p.AvatarURL,
		"avatarHdUrl":    p.AvatarHDURL,
		"weiboLevel":     p.WeiboLevel,
		"memberLevel":    p.MemberLevel,
		"verified":       p.Verified,
		"verifiedType":   p.VerifiedType,
		"verifiedReason": p.VerifiedReason,
		"scrapedAt":      p.ScrapedAt,
		"updatedAt":      p.UpdatedAt,
	}
}

const profileSelectCols = `p.uid, p.screen_name, p.gender, p.birthday, p.location, p.education,
	p.work_experience, p.sunshine_credit, p.registered_at, p.statuses_count, p.friends_count,
	p.followers_count, p.description, p.profile_url, p.avatar_url, p.avatar_hd_url,
	p.weibo_level, p.member_level, p.verified, p.verified_type, p.verified_reason,
	p.scraped_at, p.updated_at`

func (s *Server) users(r *request) (any, error) {
	db := s.gdb(r.Context())
	ownerScope := "EXISTS (SELECT 1 FROM group_members gm JOIN accounts a ON a.account_id = gm.account_id WHERE a.owner_user_id = ? AND gm.uid = p.uid)"
	if uid := r.PathValue("uid"); uid != "" {
		var p userProfileRow
		err := db.Table("user_profiles AS p").
			Select(profileSelectCols).
			Where(ownerScope+" AND p.uid = ?", r.owner, uid).
			Take(&p).Error
		if isNotFound(err) {
			return nil, apiError{404, "USER_NOT_FOUND", "User not found"}
		}
		if err != nil {
			return nil, err
		}
		return object{"user": profileObject(p)}, nil
	}
	if r.routeMethod == "POST" {
		rawUIDs := r.body["uids"].([]any)
		strUIDs := make([]string, 0, len(rawUIDs))
		for _, id := range rawUIDs {
			strUIDs = append(strUIDs, txt(id))
		}
		var rows []userProfileRow
		if len(strUIDs) > 0 {
			if err := db.Table("user_profiles AS p").
				Select(profileSelectCols).
				Where(ownerScope+" AND p.uid IN ?", r.owner, strUIDs).
				Scan(&rows).Error; err != nil {
				return nil, err
			}
		}
		by := map[string]object{}
		for _, v := range rows {
			by[v.UID] = profileObject(v)
		}
		found := []object{}
		missing := []any{}
		for _, id := range rawUIDs {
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
	memberSub := db.Table("group_members AS gm").
		Joins("JOIN accounts AS a ON a.account_id = gm.account_id").
		Where("a.owner_user_id = ?", r.owner)
	if account != "" {
		memberSub = memberSub.Where("gm.account_id = ?", account)
	}
	if group != "" {
		memberSub = memberSub.Where("gm.group_id = ?", group)
	}
	memberSub = memberSub.Select("gm.uid, MAX(gm.last_seen_at) AS seen").Group("gm.uid")

	qTrim := jsvalue.Trim(r.q.Get("q"))
	offset := r.num("offset", 0)
	limit := r.num("limit", 200)
	type userProfileWithTotal struct {
		userProfileRow
		TotalCount int64 `gorm:"column:total_count"`
	}
	listQ := db.Table("user_profiles AS p").
		Joins("JOIN (?) AS m ON m.uid = p.uid", memberSub)
	if qTrim != "" {
		pat := like(qTrim)
		listQ = listQ.Where("p.uid ILIKE ? OR p.screen_name ILIKE ?", pat, pat)
	}
	var scanned []userProfileWithTotal
	err := listQ.
		Select(profileSelectCols + ", COUNT(*) OVER () AS total_count").
		Order("m.seen DESC, p.updated_at DESC, p.uid DESC").
		Limit(limit).
		Offset(offset).
		Scan(&scanned).Error
	if err != nil {
		return nil, err
	}
	var count int64
	if len(scanned) > 0 {
		count = scanned[0].TotalCount
	} else if offset > 0 {
		countQ := db.Table("user_profiles AS p").
			Joins("JOIN (?) AS m ON m.uid = p.uid", memberSub)
		if qTrim != "" {
			pat := like(qTrim)
			countQ = countQ.Where("p.uid ILIKE ? OR p.screen_name ILIKE ?", pat, pat)
		}
		if err := countQ.Count(&count).Error; err != nil {
			return nil, err
		}
	}
	rows := make([]object, 0, len(scanned))
	for _, p := range scanned {
		rows = append(rows, profileObject(p.userProfileRow))
	}
	return object{kind: rows, "total": count}, nil
}

type historyJobRow struct {
	ID               int64   `gorm:"column:id"`
	AccountID        string  `gorm:"column:account_id"`
	GroupID          string  `gorm:"column:group_id"`
	Status           string  `gorm:"column:status"`
	JobKind          string  `gorm:"column:job_kind"`
	RequestCount     int     `gorm:"column:request_count"`
	RequestedPages   int     `gorm:"column:requested_pages"`
	IntervalSeconds  int     `gorm:"column:interval_seconds"`
	DurationSeconds  *int    `gorm:"column:duration_seconds"`
	FetchedCount     int     `gorm:"column:fetched_count"`
	SavedCount       int     `gorm:"column:saved_count"`
	Exhausted        bool    `gorm:"column:exhausted"`
	CursorMID        *string `gorm:"column:cursor_mid"`
	TargetMID        *string `gorm:"column:target_mid"`
	NextRunAt        int64   `gorm:"column:next_run_at"`
	Attempts         int     `gorm:"column:attempts"`
	PagesDone        int     `gorm:"column:pages_done"`
	CompletionReason *string `gorm:"column:completion_reason"`
	PausedAt         *int64  `gorm:"column:paused_at"`
	RetryOfJobID     *int64  `gorm:"column:retry_of_job_id"`
	CreatedAt        int64   `gorm:"column:created_at"`
	StartedAt        *int64  `gorm:"column:started_at"`
	FinishedAt       *int64  `gorm:"column:finished_at"`
	UpdatedAt        int64   `gorm:"column:updated_at"`
	ErrorCode        *string `gorm:"column:error_code"`
	SessionID        *int    `gorm:"column:session_id"`
	PayloadJSON      []byte  `gorm:"column:payload_json"`
	Error            *string `gorm:"column:error"`
	LeaseOwner       *string `gorm:"column:lease_owner"`
	LeaseExpiresAt   *int64  `gorm:"column:lease_expires_at"`
	ClaimGeneration  int     `gorm:"column:claim_generation"`
}

func historyJobObject(j historyJobRow, external, stripNils bool) object {
	out := object{
		"id":               j.ID,
		"accountId":        j.AccountID,
		"groupId":          j.GroupID,
		"status":           j.Status,
		"jobKind":          j.JobKind,
		"requestCount":     j.RequestCount,
		"requestedPages":   j.RequestedPages,
		"intervalSeconds":  j.IntervalSeconds,
		"durationSeconds":  j.DurationSeconds,
		"fetchedCount":     j.FetchedCount,
		"savedCount":       j.SavedCount,
		"exhausted":        j.Exhausted,
		"cursorMid":        j.CursorMID,
		"targetMid":        j.TargetMID,
		"nextRunAt":        j.NextRunAt,
		"attempts":         j.Attempts,
		"pagesDone":        j.PagesDone,
		"completionReason": j.CompletionReason,
		"pausedAt":         j.PausedAt,
		"retryOfJobId":     j.RetryOfJobID,
		"createdAt":        j.CreatedAt,
		"startedAt":        j.StartedAt,
		"finishedAt":       j.FinishedAt,
		"updatedAt":        j.UpdatedAt,
	}
	if external {
		out["errorCode"] = j.ErrorCode
	} else {
		var payload any
		if len(j.PayloadJSON) > 0 {
			_ = json.Unmarshal(j.PayloadJSON, &payload)
		}
		out["sessionId"] = j.SessionID
		out["payloadJson"] = payload
		out["error"] = j.Error
		out["leaseOwner"] = j.LeaseOwner
		out["leaseExpiresAt"] = j.LeaseExpiresAt
		out["claimGeneration"] = j.ClaimGeneration
	}
	if stripNils && !external {
		for k, v := range out {
			if isNilValue(v) {
				delete(out, k)
			}
		}
	}
	return out
}

func isNilValue(v any) bool {
	if v == nil {
		return true
	}
	switch x := v.(type) {
	case *int:
		return x == nil
	case *int64:
		return x == nil
	case *string:
		return x == nil
	}
	return false
}

const historyJobSelectCols = `j.id, j.account_id, j.group_id, j.status, j.job_kind,
	j.request_count, j.requested_pages, j.interval_seconds, j.duration_seconds,
	j.fetched_count, j.saved_count, j.exhausted <> 0 AS exhausted,
	j.cursor_mid, j.target_mid, j.next_run_at, j.attempts, j.pages_done,
	j.completion_reason, j.paused_at, j.retry_of_job_id,
	j.created_at, j.started_at, j.finished_at, j.updated_at`

func (s *Server) history(r *request) (any, error) {
	db := s.gdb(r.Context())
	external := strings.HasPrefix(r.URL.Path, "/api/v1/")
	cols := historyJobSelectCols
	if external {
		cols += `, CASE WHEN j.completion_reason = 'source-exhausted' THEN 'HISTORY_SOURCE_EXHAUSTED' WHEN j.status = 'failed' THEN 'HISTORY_JOB_FAILED' END AS error_code`
	} else {
		cols += `, j.session_id, j.payload_json, j.error, j.lease_owner, j.lease_expires_at, j.claim_generation`
	}
	q := db.Table("history_jobs AS j").
		Joins("JOIN accounts AS a ON a.account_id = j.account_id").
		Where("a.owner_user_id = ?", r.owner).
		Select(cols)

	notFound := apiError{404, "HISTORY_JOB_NOT_FOUND", "History job not found"}
	if r.URL.Path == "/api/v1/history-jobs" {
		a, g := r.q.Get("accountId"), r.q.Get("groupId")
		if g != "" && a == "" {
			return nil, apiError{400, "ACCOUNT_REQUIRED", "accountId is required with groupId"}
		}
		if a != "" {
			var accCount int64
			if err := db.Model(&models.Account{}).Where("owner_user_id = ? AND account_id = ?", r.owner, a).Count(&accCount).Error; err != nil {
				return nil, err
			}
			if accCount == 0 {
				return nil, apiError{404, "ACCOUNT_NOT_FOUND", "Account not found"}
			}
			q = q.Where("j.account_id = ?", a)
		}
		if g != "" {
			ok, err := s.hasGroup(r, a, g)
			if err != nil {
				return nil, err
			}
			if !ok {
				return nil, apiError{404, "GROUP_NOT_FOUND", "Group not found"}
			}
			q = q.Where("j.group_id = ?", g)
		}
		if kind := r.q.Get("jobKind"); kind != "" {
			q = q.Where("j.job_kind = ?", kind)
		}
		if status := r.q.Get("status"); status != "" && status != "all" {
			q = q.Where("j.status = ?", status)
		}
		limit, offset := r.num("limit", 20), r.num("offset", 0)
		var scanned []historyJobRow
		if err := q.Order("j.created_at DESC, j.id DESC").Limit(limit + 1).Offset(offset).Scan(&scanned).Error; err != nil {
			return nil, err
		}
		var next any
		more := len(scanned) > limit
		if more {
			scanned = scanned[:limit]
			if offset+limit <= 10000 {
				next = offset + limit
			}
		}
		rows := make([]object, 0, len(scanned))
		for _, j := range scanned {
			rows = append(rows, historyJobObject(j, external, false))
		}
		return object{"jobs": rows, "pagination": object{"truncated": more, "nextOffset": next}}, nil
	}
	if id := r.PathValue("id"); id != "" {
		n, err := strconv.ParseInt(id, 10, 32)
		if err != nil || n < 1 {
			return nil, notFound
		}
		q = q.Where("j.id = ?", n)
	} else {
		a, g := r.q.Get("accountId"), r.q.Get("groupId")
		exists, err := s.hasGroup(r, a, g)
		if err != nil {
			return nil, err
		}
		if !exists {
			return nil, apiError{404, "GROUP_NOT_FOUND", "Group not found"}
		}
		q = q.Where("j.account_id = ? AND j.group_id = ? AND j.status IN ('queued', 'running', 'paused', 'canceling')", a, g).
			Order("j.created_at DESC, j.id DESC").
			Limit(1)
	}
	var scanned []historyJobRow
	if err := q.Scan(&scanned).Error; err != nil {
		return nil, err
	}
	if len(scanned) == 0 {
		if r.PathValue("id") != "" {
			return nil, notFound
		}
		return object{"job": nil}, nil
	}
	return object{"job": historyJobObject(scanned[0], external, true)}, nil
}

func (s *Server) hasGroup(r *request, account, group string) (bool, error) {
	var count int64
	err := s.gdb(r.Context()).
		Table("groups AS g").
		Joins("JOIN accounts AS a ON a.account_id = g.account_id").
		Where("a.owner_user_id = ? AND g.account_id = ? AND g.group_id = ?", r.owner, account, group).
		Count(&count).Error
	return count > 0, err
}

func (s *Server) groupCollectionStatus(r *request) (any, error) {
	db := s.gdb(r.Context())
	a, g := r.PathValue("accountId"), r.PathValue("groupId")
	var grp struct {
		Tracked    int    `gorm:"column:tracked"`
		LastPollAt *int64 `gorm:"column:last_poll_at"`
	}
	err := db.Table("groups AS g").
		Joins("JOIN accounts AS a ON a.account_id = g.account_id").
		Where("a.owner_user_id = ? AND g.account_id = ? AND g.group_id = ?", r.owner, a, g).
		Select("g.tracked, g.last_poll_at").
		Take(&grp).Error
	if isNotFound(err) {
		return nil, apiError{404, "GROUP_NOT_FOUND", "Group not found"}
	}
	if err != nil {
		return nil, err
	}

	var newestMid, oldestMid *string
	lastPollAt := grp.LastPollAt
	var lastHistoryAt *int64

	var latest models.CrawlSession
	err = db.Model(&models.CrawlSession{}).
		Where("account_id = ? AND group_id = ?", a, g).
		Select("session_newest, session_oldest, last_poll_at, last_history_at").
		Order("id DESC").
		Limit(1).
		Take(&latest).Error
	if err == nil {
		newestMid = &latest.SessionNewest
		oldestMid = &latest.SessionOldest
		lastPollAt = latest.LastPollAt
		lastHistoryAt = latest.LastHistoryAt
	} else if !isNotFound(err) {
		return nil, err
	}

	orderedSub := db.Table("crawl_sessions AS s").
		Joins("JOIN accounts AS a ON a.account_id = s.account_id").
		Where("s.account_id = ? AND s.group_id = ? AND a.owner_user_id = ? AND s.session_newest <> '0' AND s.session_oldest <> '0'", a, g, r.owner).
		Select("s.id AS session_id, s.session_oldest AS cursor_mid, s.gap_filled_at, LAG(s.session_newest) OVER (ORDER BY s.id) AS target_mid")

	type gapRow struct {
		SessionID  int    `gorm:"column:session_id"`
		CursorMid  string `gorm:"column:cursor_mid"`
		TargetMid  string `gorm:"column:target_mid"`
		TotalCount int64  `gorm:"column:total_count"`
	}
	var gapRows []gapRow
	if err := db.Table("(?) AS ordered", orderedSub).
		Select("session_id, cursor_mid, target_mid, COUNT(*) OVER () AS total_count").
		Where("target_mid IS NOT NULL AND gap_filled_at IS NULL").
		Order("session_id").
		Limit(100).
		Scan(&gapRows).Error; err != nil {
		return nil, err
	}
	var gapTotal int64
	if len(gapRows) > 0 {
		gapTotal = gapRows[0].TotalCount
	}
	gaps := make([]object, 0, len(gapRows))
	for _, gap := range gapRows {
		gaps = append(gaps, object{
			"sessionId": gap.SessionID,
			"cursorMid": gap.CursorMid,
			"targetMid": gap.TargetMid,
		})
	}

	var activeScanned []historyJobRow
	err = db.Table("history_jobs AS j").
		Joins("JOIN accounts AS a ON a.account_id = j.account_id").
		Where("a.owner_user_id = ? AND j.account_id = ? AND j.group_id = ? AND j.status IN ('queued', 'running', 'paused', 'canceling')", r.owner, a, g).
		Select(historyJobSelectCols + `, CASE WHEN j.completion_reason = 'source-exhausted' THEN 'HISTORY_SOURCE_EXHAUSTED' WHEN j.status = 'failed' THEN 'HISTORY_JOB_FAILED' END AS error_code`).
		Order("j.created_at DESC, j.id DESC").
		Limit(1).
		Scan(&activeScanned).Error
	if err != nil {
		return nil, err
	}
	var activeJob any
	if len(activeScanned) > 0 {
		activeJob = historyJobObject(activeScanned[0], true, false)
	}

	return object{
		"accountId":     a,
		"groupId":       g,
		"tracked":       grp.Tracked == 1,
		"newestMid":     newestMid,
		"oldestMid":     oldestMid,
		"lastPollAt":    lastPollAt,
		"lastHistoryAt": lastHistoryAt,
		"openGapCount":  gapTotal,
		"hasOpenGap":    gapTotal > 0,
		"gaps":          gaps,
		"gapsTruncated": gapTotal > 100,
		"activeJob":     activeJob,
	}, nil
}
