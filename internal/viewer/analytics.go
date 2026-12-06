package viewer

import (
	"strings"

	"gorm.io/gorm"

	"weibogroup/internal/jsvalue"
)

func (s *Server) analytics(r *request) (any, error) {
	ctx := r.Context()
	db := s.gdb(ctx)
	if strings.HasSuffix(r.URL.Path, "/stats") {
		var res struct {
			TrackedGroups int64 `gorm:"column:tracked_groups"`
			TotalMessages int64 `gorm:"column:total_messages"`
			ScrapedUsers  int64 `gorm:"column:scraped_users"`
			TotalMembers  int64 `gorm:"column:total_members"`
		}
		err := db.Table("(SELECT 1) AS _").
			Select(`
				(SELECT COUNT(*) FROM groups g JOIN accounts a ON a.account_id = g.account_id WHERE a.owner_user_id = ? AND g.tracked = 1) AS tracked_groups,
				(SELECT COALESCE(SUM(c.message_count), 0) FROM group_message_counts c JOIN accounts a ON a.account_id = c.account_id WHERE a.owner_user_id = ?) AS total_messages,
				(SELECT COUNT(DISTINCT p.uid) FROM group_members gm JOIN accounts a ON a.account_id = gm.account_id JOIN user_profiles p ON p.uid = gm.uid WHERE a.owner_user_id = ?) AS scraped_users,
				(SELECT COUNT(*) FROM group_members gm JOIN accounts a ON a.account_id = gm.account_id WHERE a.owner_user_id = ?) AS total_members`,
				r.owner, r.owner, r.owner, r.owner).
			Scan(&res).Error
		if err != nil {
			return nil, err
		}
		return object{
			"trackedGroups": res.TrackedGroups,
			"totalMessages": res.TotalMessages,
			"scrapedUsers":  res.ScrapedUsers,
			"totalMembers":  res.TotalMembers,
		}, nil
	}
	account, group := r.q.Get("accountId"), r.q.Get("groupId")
	timeseriesRoute := strings.HasSuffix(r.URL.Path, "/stats/timeseries")
	keywordRoute := strings.HasSuffix(r.URL.Path, "/keyword-stats") || strings.HasSuffix(r.URL.Path, "/stats/keyword")
	adminUsersRoute := strings.HasSuffix(r.URL.Path, "/stats/users")
	if err := scope(account, group); err != nil {
		return nil, err
	}
	if adminUsersRoute && account == "" {
		return object{"users": []object{}}, nil
	}
	keyword := jsvalue.Trim(r.q.Get("keyword"))
	if keywordRoute && keyword == "" {
		return nil, apiError{400, "INVALID_KEYWORD", "keyword must contain at least one non-whitespace character"}
	}
	f, err := s.selection(r)
	if err != nil {
		return nil, err
	}
	if timeseriesRoute {
		return s.buckets(r, f)
	}
	if keywordRoute {
		f.gWhere += " AND " + contentPredicate(keyword, like(keyword), &f.gArgs)
		return s.buckets(r, f)
	}
	limit, offset := r.num("limit", 100), r.num("offset", 0)
	sortBy := r.q.Get("sort")
	orderClause := "ranked.msg_count DESC, ranked.uid ASC"
	switch sortBy {
	case "count_asc":
		orderClause = "ranked.msg_count ASC, ranked.uid ASC"
	case "recent_desc":
		orderClause = "ranked.last_message_time DESC NULLS LAST, ranked.msg_count DESC, ranked.uid ASC"
	case "recent_asc":
		orderClause = "ranked.last_message_time ASC NULLS LAST, ranked.msg_count ASC, ranked.uid ASC"
	case "name_asc":
		orderClause = "LOWER(COALESCE(NULLIF(u.screen_name, ''), NULLIF(up.screen_name, ''), ranked.uid)) ASC, ranked.uid ASC"
	}

	type userStatRow struct {
		UID             string  `gorm:"column:uid"`
		ScreenName      *string `gorm:"column:screen_name"`
		AvatarURL       *string `gorm:"column:avatar_url"`
		MsgCount        int64   `gorm:"column:msg_count"`
		LastMessageTime *int64  `gorm:"column:last_message_time"`
	}
	var statRows []userStatRow
	nameSub := db.Session(&gorm.Session{NewDB: true}).Table("messages AS m").
		Where("m.account_id = ? AND m.sender_uid = ranked.uid AND m.is_system = 0 AND m.is_deleted = 0", account)
	if group != "" {
		nameSub = nameSub.Where("m.group_id = ?", group)
	}
	nameExpr := nameSub.Select("MAX(NULLIF(m.sender_name, ''))")

	var agg *gorm.DB
	if f.from != nil || f.to != nil {
		agg = f.stage1Query(db, f.expr != nil && f.expr.usesUsersTable(account)).
			Where("m.is_system = 0 AND m.sender_uid <> '' AND char_length(m.sender_uid) <= 128").
			Select("m.sender_uid AS uid, COUNT(*) AS msg_count, MAX(m.message_time) AS last_message_time").
			Group("m.sender_uid")
	} else {
		agg = db.Table("user_message_stats AS st").
			Joins("JOIN accounts AS a ON a.account_id = st.account_id").
			Where("a.owner_user_id = ? AND st.account_id = ?", r.owner, account)
		if group != "" {
			agg = agg.Where("st.group_id = ?", group)
		}
		agg = agg.Select("st.sender_uid AS uid, SUM(st.message_count) AS msg_count, MAX(st.last_message_time) AS last_message_time").
			Group("st.sender_uid")
	}

	err = db.Table("(?) AS ranked", agg).
		Joins("LEFT JOIN users AS u ON u.account_id = ? AND u.uid = ranked.uid", account).
		Joins("LEFT JOIN user_profiles AS up ON up.uid = ranked.uid").
		Select("ranked.uid, COALESCE(NULLIF(u.screen_name, ''), NULLIF(up.screen_name, ''), (?)) AS screen_name, COALESCE(NULLIF(u.avatar_url, ''), NULLIF(up.avatar_url, '')) AS avatar_url, ranked.msg_count, ranked.last_message_time", nameExpr).
		Order(orderClause).
		Limit(limit + 1).
		Offset(offset).
		Scan(&statRows).Error
	if err != nil {
		return nil, err
	}
	var next any
	if len(statRows) > limit {
		statRows = statRows[:limit]
		next = offset + limit
	}
	users := make([]object, 0, len(statRows))
	for _, r := range statRows {
		users = append(users, object{
			"uid":             r.UID,
			"screenName":      r.ScreenName,
			"avatarUrl":       r.AvatarURL,
			"msgCount":        r.MsgCount,
			"lastMessageTime": r.LastMessageTime,
		})
	}
	return object{"users": users, "nextOffset": next}, nil
}
