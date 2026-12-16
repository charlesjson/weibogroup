package viewer

import (
	"strings"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
)

func (s *Server) analytics(r *request) (any, error) {
	ctx := r.Context()
	db := s.gdb(ctx)
	if strings.HasSuffix(r.URL.Path, "/stats") {
		var trackedGroups, totalMessages, scrapedUsers, totalMembers int64
		if err := db.Model(&models.Group{}).
			Joins("JOIN accounts AS a ON a.account_id = groups.account_id").
			Where(clause.Eq{Column: clause.Column{Raw: true, Name: "a.owner_user_id"}, Value: r.owner}).
			Where(clause.Eq{Column: clause.Column{Raw: true, Name: "groups.tracked"}, Value: 1}).
			Count(&trackedGroups).Error; err != nil {
			return nil, err
		}
		if err := db.Table("group_message_counts AS c").
			Joins("JOIN accounts AS a ON a.account_id = c.account_id").
			Where(clause.Eq{Column: clause.Column{Raw: true, Name: "a.owner_user_id"}, Value: r.owner}).
			Select("COALESCE(SUM(c.message_count), 0)").
			Scan(&totalMessages).Error; err != nil {
			return nil, err
		}
		if err := db.Model(&models.GroupMember{}).
			Joins("JOIN accounts AS a ON a.account_id = group_members.account_id").
			Joins("JOIN user_profiles AS p ON p.uid = group_members.uid").
			Where(clause.Eq{Column: clause.Column{Raw: true, Name: "a.owner_user_id"}, Value: r.owner}).
			Select("COUNT(DISTINCT p.uid)").
			Scan(&scrapedUsers).Error; err != nil {
			return nil, err
		}
		if err := db.Model(&models.GroupMember{}).
			Joins("JOIN accounts AS a ON a.account_id = group_members.account_id").
			Where(clause.Eq{Column: clause.Column{Raw: true, Name: "a.owner_user_id"}, Value: r.owner}).
			Count(&totalMembers).Error; err != nil {
			return nil, err
		}
		return object{
			"trackedGroups": trackedGroups,
			"totalMessages": totalMessages,
			"scrapedUsers":  scrapedUsers,
			"totalMembers":  totalMembers,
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
		f.extraConds = append(f.extraConds, contentClause(keyword, like(keyword)))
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
	nameSub := db.Session(&gorm.Session{NewDB: true}).
		Model(&models.Message{}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "messages.account_id"}, Value: account}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "messages.sender_uid"}, Value: clause.Column{Raw: true, Name: "ranked.uid"}}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "messages.is_system"}, Value: 0}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "messages.is_deleted"}, Value: 0})
	if group != "" {
		nameSub = nameSub.Where(clause.Eq{Column: clause.Column{Raw: true, Name: "messages.group_id"}, Value: group})
	}
	nameExpr := nameSub.Select("MAX(NULLIF(messages.sender_name, ''))")

	var agg *gorm.DB
	if f.from != nil || f.to != nil {
		agg = f.stage1Query(db, f.expr != nil && f.expr.usesUsersTableWithLookup(account, f.users)).
			Where(clause.Eq{Column: clause.Column{Raw: true, Name: "m.is_system"}, Value: 0}).
			Where("m.sender_uid <> '' AND char_length(m.sender_uid) <= 128").
			Select("m.sender_uid AS uid, COUNT(*) AS msg_count, MAX(m.message_time) AS last_message_time").
			Group("m.sender_uid")
	} else {
		agg = db.Table("user_message_stats AS st").
			Joins("JOIN accounts AS a ON a.account_id = st.account_id").
			Where(clause.Eq{Column: clause.Column{Raw: true, Name: "a.owner_user_id"}, Value: r.owner}).
			Where(clause.Eq{Column: clause.Column{Raw: true, Name: "st.account_id"}, Value: account})
		if group != "" {
			agg = agg.Where(clause.Eq{Column: clause.Column{Raw: true, Name: "st.group_id"}, Value: group})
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
