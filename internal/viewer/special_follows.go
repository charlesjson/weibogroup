package viewer

import (
	"context"
	"maps"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
)

const (
	maxSpecialFollows             = 200
	maxSpecialFollowAliasLen      = 60
	maxUnreadSpecialFollowsReturn = 200
	specialFollowCacheTTL         = 5 * time.Second
)

type cachedSpecialFollows struct {
	follows   map[string]string
	fetchedAt time.Time
}

func validateSpecialFollowInput(rawUID, rawAlias string, checkAlias bool) (string, string, error) {
	uid := jsvalue.Trim(rawUID)
	if !filterSenderUIDPattern.MatchString(uid) {
		return "", "", apiError{400, "INVALID_SPECIAL_FOLLOW_UID", "Special follow UID must be a positive integer string"}
	}
	alias := jsvalue.Trim(rawAlias)
	if checkAlias && (containsControlChars(alias) || utf8.RuneCountInString(alias) > maxSpecialFollowAliasLen) {
		return "", "", apiError{400, "INVALID_SPECIAL_FOLLOW_ALIAS", "Alias must be single-line and at most 60 characters"}
	}
	return uid, alias, nil
}

func sortedFollowUIDs(m map[string]string) []string {
	uids := make([]string, 0, len(m))
	for uid := range m {
		uids = append(uids, uid)
	}
	slices.Sort(uids)
	return uids
}

func truncateRunes(s string, maxRunes int) string {
	s = strings.Join(strings.Fields(s), " ")
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	return string(runes[:maxRunes]) + "…"
}

func (s *Server) invalidateSpecialFollowCache(owner string) {
	s.specialFollowMu.Lock()
	if s.specialFollowCache != nil {
		delete(s.specialFollowCache, owner)
	}
	s.specialFollowMu.Unlock()
}

func (s *Server) loadEnabledSpecialFollows(ctx context.Context, owner string) map[string]string {
	if s == nil || s.orm == nil || owner == "" {
		return nil
	}
	now := time.Now()
	s.specialFollowMu.RLock()
	if s.specialFollowCache != nil {
		if entry, ok := s.specialFollowCache[owner]; ok && now.Sub(entry.fetchedAt) < specialFollowCacheTTL {
			out := maps.Clone(entry.follows)
			s.specialFollowMu.RUnlock()
			return out
		}
	}
	s.specialFollowMu.RUnlock()

	var rows []models.SpecialFollow
	if err := s.gdb(ctx).
		Select("uid, alias").
		Where("owner_user_id = ? AND enabled = ?", owner, true).
		Find(&rows).Error; err != nil {
		return nil
	}
	out := make(map[string]string, len(rows))
	for _, r := range rows {
		out[r.UID] = r.Alias
	}

	s.specialFollowMu.Lock()
	if s.specialFollowCache == nil {
		s.specialFollowCache = map[string]cachedSpecialFollows{}
	}
	s.specialFollowCache[owner] = cachedSpecialFollows{follows: maps.Clone(out), fetchedAt: now}
	s.specialFollowMu.Unlock()
	return out
}

type specialFollowRow struct {
	UID        string  `gorm:"column:uid"`
	Alias      string  `gorm:"column:alias"`
	Enabled    bool    `gorm:"column:enabled"`
	CreatedAt  int64   `gorm:"column:created_at"`
	UpdatedAt  int64   `gorm:"column:updated_at"`
	ScreenName *string `gorm:"column:screen_name"`
	AvatarURL  *string `gorm:"column:avatar_url"`
}

func (r specialFollowRow) toObject() object {
	return object{
		"uid":        r.UID,
		"alias":      r.Alias,
		"enabled":    r.Enabled,
		"createdAt":  r.CreatedAt,
		"updatedAt":  r.UpdatedAt,
		"screenName": ptrVal(r.ScreenName),
		"avatarUrl":  ptrVal(r.AvatarURL),
	}
}

func fetchSpecialFollowRow(db *gorm.DB, owner, uid string) (specialFollowRow, error) {
	var row specialFollowRow
	err := db.Table("special_follows AS sf").
		Joins("LEFT JOIN user_profiles AS up ON up.uid = sf.uid").
		Where("sf.owner_user_id = ? AND sf.uid = ?", owner, uid).
		Select("sf.uid, sf.alias, sf.enabled, sf.created_at, sf.updated_at, up.screen_name, up.avatar_url").
		Take(&row).Error
	return row, err
}

func (s *Server) listSpecialFollows(r *request) (any, error) {
	if s.orm == nil {
		return object{"follows": []object{}, "maxCount": maxSpecialFollows}, nil
	}
	var scanned []specialFollowRow
	if err := s.gdb(r.Context()).
		Table("special_follows AS sf").
		Joins("LEFT JOIN user_profiles AS up ON up.uid = sf.uid").
		Where("sf.owner_user_id = ?", r.owner).
		Select("sf.uid, sf.alias, sf.enabled, sf.created_at, sf.updated_at, up.screen_name, up.avatar_url").
		Order("sf.created_at DESC, sf.uid ASC").
		Scan(&scanned).Error; err != nil {
		return nil, err
	}
	out := make([]object, 0, len(scanned))
	for _, row := range scanned {
		out = append(out, row.toObject())
	}
	return object{"follows": out, "maxCount": maxSpecialFollows}, nil
}

func (s *Server) createSpecialFollow(r *request) (any, error) {
	if s.orm == nil {
		return nil, apiError{503, "DATABASE_UNAVAILABLE", "Database unavailable"}
	}
	uid, alias, err := validateSpecialFollowInput(txt(r.body["uid"]), txt(r.body["alias"]), true)
	if err != nil {
		return nil, err
	}
	enabled := true
	if rawEnabled, ok := r.body["enabled"].(bool); ok {
		enabled = rawEnabled
	}

	var created specialFollowRow
	err = s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var count int64
		if err := tx.Model(&models.SpecialFollow{}).
			Where("owner_user_id = ?", r.owner).
			Count(&count).Error; err != nil {
			return err
		}
		if count >= maxSpecialFollows {
			return apiError{400, "TOO_MANY_SPECIAL_FOLLOWS", "At most 200 special follow users are allowed"}
		}
		var dup int64
		if err := tx.Model(&models.SpecialFollow{}).
			Where("owner_user_id = ? AND uid = ?", r.owner, uid).
			Count(&dup).Error; err != nil {
			return err
		}
		if dup > 0 {
			return apiError{409, "DUPLICATE_SPECIAL_FOLLOW", "User UID is already in special follows"}
		}
		now := time.Now().Unix()
		row := models.SpecialFollow{
			OwnerUserID: r.owner,
			UID:         uid,
			Alias:       alias,
			Enabled:     enabled,
			CreatedAt:   now,
			UpdatedAt:   now,
		}
		if err := tx.Create(&row).Error; err != nil {
			if constraint(err, "") {
				return apiError{409, "DUPLICATE_SPECIAL_FOLLOW", "User UID is already in special follows"}
			}
			return err
		}
		created, err = fetchSpecialFollowRow(tx, r.owner, uid)
		return err
	})
	if err != nil {
		return nil, err
	}
	s.invalidateSpecialFollowCache(r.owner)
	return object{"follow": created.toObject()}, nil
}

func (s *Server) updateSpecialFollow(r *request) (any, error) {
	if s.orm == nil {
		return nil, apiError{503, "DATABASE_UNAVAILABLE", "Database unavailable"}
	}
	uid := jsvalue.Trim(r.PathValue("uid"))
	if !filterSenderUIDPattern.MatchString(uid) {
		return nil, apiError{400, "INVALID_SPECIAL_FOLLOW_UID", "Special follow UID must be a positive integer string"}
	}
	updates := map[string]any{
		"updated_at": time.Now().Unix(),
	}
	if _, hasAlias := r.body["alias"]; hasAlias {
		_, alias, err := validateSpecialFollowInput(uid, txt(r.body["alias"]), true)
		if err != nil {
			return nil, err
		}
		updates["alias"] = alias
	}
	if rawEnabled, ok := r.body["enabled"].(bool); ok {
		updates["enabled"] = rawEnabled
	}

	var updated specialFollowRow
	err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		res := tx.Model(&models.SpecialFollow{}).
			Where("owner_user_id = ? AND uid = ?", r.owner, uid).
			Updates(updates)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return apiError{404, "SPECIAL_FOLLOW_NOT_FOUND", "Special follow not found"}
		}
		var err error
		updated, err = fetchSpecialFollowRow(tx, r.owner, uid)
		return err
	})
	if err != nil {
		return nil, err
	}
	s.invalidateSpecialFollowCache(r.owner)
	return object{"follow": updated.toObject()}, nil
}

func (s *Server) deleteSpecialFollow(r *request) (any, error) {
	if s.orm == nil {
		return nil, apiError{503, "DATABASE_UNAVAILABLE", "Database unavailable"}
	}
	uid := jsvalue.Trim(r.PathValue("uid"))
	if !filterSenderUIDPattern.MatchString(uid) {
		return nil, apiError{400, "INVALID_SPECIAL_FOLLOW_UID", "Special follow UID must be a positive integer string"}
	}
	res := s.gdb(r.Context()).
		Where("owner_user_id = ? AND uid = ?", r.owner, uid).
		Delete(&models.SpecialFollow{})
	if res.Error != nil {
		return nil, res.Error
	}
	s.invalidateSpecialFollowCache(r.owner)
	return object{"ok": true, "deleted": res.RowsAffected}, nil
}

func (s *Server) groupUnreadSpecialFollows(r *request) (any, error) {
	ctx := r.Context()
	followMap := s.loadEnabledSpecialFollows(ctx, r.owner)
	if len(followMap) == 0 {
		return object{"count": 0, "truncated": false, "messages": []object{}, "followUids": []string{}}, nil
	}
	followUIDs := sortedFollowUIDs(followMap)
	a, g := r.PathValue("accountId"), r.PathValue("groupId")
	db := s.gdb(ctx)
	var meta struct {
		ReadMessageID   *string `gorm:"column:read_message_id"`
		ReadMessageTime *int64  `gorm:"column:read_message_time"`
	}
	err := db.Table("groups AS g").
		Joins("JOIN accounts AS a ON a.account_id = g.account_id").
		Joins("LEFT JOIN group_read_positions AS rp ON rp.owner_user_id = a.owner_user_id AND rp.account_id = g.account_id AND rp.group_id = g.group_id").
		Where("a.owner_user_id = ? AND g.account_id = ? AND g.group_id = ?", r.owner, a, g).
		Select("rp.message_id AS read_message_id, rp.message_time AS read_message_time").
		Take(&meta).Error
	if isNotFound(err) {
		return nil, apiError{404, "GROUP_NOT_FOUND", "Group not found"}
	}
	if err != nil {
		return nil, err
	}

	filterCfg := s.loadMessageFilterConfig(ctx, r.owner)
	baseQuery := func() *gorm.DB {
		q := db.Session(&gorm.Session{NewDB: true}).
			Table("messages AS m").
			Where("m.account_id = ? AND m.group_id = ? AND m.is_deleted = 0 AND m.is_system = 0 AND m.sender_uid IN ?", a, g, followUIDs)
		q = applyMessageFilterToGorm(q, filterCfg, "m")
		if meta.ReadMessageID != nil {
			rpTime := int64(0)
			if meta.ReadMessageTime != nil {
				rpTime = *meta.ReadMessageTime
			}
			rpID := *meta.ReadMessageID
			q = q.Where("COALESCE(m.message_time, 0) >= ? AND (COALESCE(m.message_time, 0), "+models.MessageIDOrder+", m.message_id) > (?, ?, ?)", rpTime, rpTime, models.MessageIDOrderKey(rpID), rpID)
		}
		return q
	}

	var total int64
	if err := baseQuery().Count(&total).Error; err != nil {
		return nil, err
	}
	if total == 0 {
		return object{"count": 0, "truncated": false, "messages": []object{}, "followUids": followUIDs}, nil
	}

	type unreadSpecialRow struct {
		MessageID   string  `gorm:"column:message_id"`
		MessageTime *int64  `gorm:"column:message_time"`
		SenderUID   string  `gorm:"column:sender_uid"`
		SenderName  *string `gorm:"column:sender_name"`
		Content     *string `gorm:"column:content"`
	}
	var scanned []unreadSpecialRow
	if err := baseQuery().
		Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
		Select("m.message_id, m.message_time, m.sender_uid, COALESCE(NULLIF(m.sender_name, ''), NULLIF(u.screen_name, ''), m.sender_uid) AS sender_name, LEFT(m.content, 512) AS content").
		Order(messageOrderExpr("m.")).
		Limit(maxUnreadSpecialFollowsReturn).
		Scan(&scanned).Error; err != nil {
		return nil, err
	}
	out := make([]object, 0, len(scanned))
	for _, row := range scanned {
		out = append(out, object{
			"messageId":      row.MessageID,
			"messageTime":    ptrVal(row.MessageTime),
			"senderUid":      row.SenderUID,
			"senderName":     ptrVal(row.SenderName),
			"alias":          followMap[row.SenderUID],
			"contentPreview": truncateRunes(ptrStrValue(row.Content), 120),
		})
	}
	return object{
		"count":      total,
		"truncated":  total > int64(len(out)),
		"messages":   out,
		"followUids": followUIDs,
	}, nil
}

func ptrStrValue(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func (s *Server) specialFollowUnreadSummary(r *request) (any, error) {
	ctx := r.Context()
	followMap := s.loadEnabledSpecialFollows(ctx, r.owner)
	if len(followMap) == 0 {
		return object{"followUids": []string{}, "byGroup": object{}}, nil
	}
	followUIDs := sortedFollowUIDs(followMap)
	filterCfg := s.loadMessageFilterConfig(ctx, r.owner)
	accountID := jsvalue.Trim(r.q.Get("accountId"))

	q := s.gdb(ctx).
		Table("messages AS m").
		Joins("JOIN groups AS g ON g.account_id = m.account_id AND g.group_id = m.group_id").
		Joins("JOIN accounts AS a ON a.account_id = m.account_id").
		Joins("LEFT JOIN group_read_positions AS rp ON rp.owner_user_id = a.owner_user_id AND rp.account_id = m.account_id AND rp.group_id = m.group_id").
		Where("a.owner_user_id = ? AND m.is_deleted = 0 AND m.is_system = 0 AND m.sender_uid IN ?", r.owner, followUIDs)
	if accountID != "" {
		q = q.Where("m.account_id = ?", accountID)
	}
	q = applyMessageFilterToGorm(q, filterCfg, "m")
	q = q.Where("(rp.message_id IS NULL OR (COALESCE(m.message_time, 0) >= COALESCE(rp.message_time, 0) AND (COALESCE(m.message_time, 0), " + models.MessageIDOrder + ", m.message_id) > (COALESCE(rp.message_time, -1), " + models.MessageIDOrderFor("rp.message_id") + ", rp.message_id)))")

	type summaryRow struct {
		AccountID   string `gorm:"column:account_id"`
		GroupID     string `gorm:"column:group_id"`
		UnreadCount int64  `gorm:"column:unread_count"`
	}
	var scanned []summaryRow
	if err := q.Select("m.account_id, m.group_id, COUNT(*) AS unread_count").
		Group("m.account_id, m.group_id").
		Scan(&scanned).Error; err != nil {
		return nil, err
	}
	byGroup := object{}
	for _, row := range scanned {
		byGroup[row.GroupID] = object{
			"accountId": row.AccountID,
			"groupId":   row.GroupID,
			"count":     row.UnreadCount,
		}
	}
	return object{
		"followUids": followUIDs,
		"byGroup":    byGroup,
	}, nil
}
