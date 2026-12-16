package viewer

import (
	"context"
	"maps"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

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

func anySliceFromStrings(items []string) []any {
	out := make([]any, len(items))
	for i, s := range items {
		out[i] = s
	}
	return out
}

func truncateRunes(s string, maxRunes int) string {
	s = strings.Join(strings.Fields(s), " ")
	if maxRunes <= 0 || utf8.RuneCountInString(s) <= maxRunes {
		return s
	}
	runes := []rune(s)
	return string(runes[:maxRunes]) + "…"
}

func compareSpecialFollowMID(a, b string) int {
	if ka, kb := models.MessageIDOrderKey(a), models.MessageIDOrderKey(b); ka != kb {
		return strings.Compare(ka, kb)
	}
	return strings.Compare(a, b)
}

func isAfterReadPosition(msgTime *int64, msgID string, rp *models.GroupReadPosition) bool {
	if rp == nil || rp.MessageID == "" {
		return true
	}
	var t int64
	if msgTime != nil {
		t = *msgTime
	}
	if t != rp.MessageTime {
		return t > rp.MessageTime
	}
	return compareSpecialFollowMID(msgID, rp.MessageID) > 0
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
		Model(&models.SpecialFollow{}).
		Select("uid", "alias").
		Where(map[string]any{"owner_user_id": owner, "enabled": true}).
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

func enrichSpecialFollowObjects(ctx context.Context, db *gorm.DB, rows []models.SpecialFollow) ([]object, error) {
	out := make([]object, 0, len(rows))
	if len(rows) == 0 {
		return out, nil
	}
	uidSet := make(map[string]struct{}, len(rows))
	uids := make([]string, 0, len(rows))
	for _, r := range rows {
		if _, seen := uidSet[r.UID]; !seen {
			uidSet[r.UID] = struct{}{}
			uids = append(uids, r.UID)
		}
	}
	var profiles []models.UserProfile
	if err := db.WithContext(ctx).
		Model(&models.UserProfile{}).
		Select("uid", "screen_name", "avatar_url").
		Where(clause.IN{Column: "uid", Values: anySliceFromStrings(uids)}).
		Find(&profiles).Error; err != nil {
		return nil, err
	}
	byUID := make(map[string]models.UserProfile, len(profiles))
	for _, p := range profiles {
		byUID[p.UID] = p
	}
	for _, r := range rows {
		p := byUID[r.UID]
		out = append(out, object{
			"uid":        r.UID,
			"alias":      r.Alias,
			"enabled":    r.Enabled,
			"createdAt":  r.CreatedAt,
			"updatedAt":  r.UpdatedAt,
			"screenName": ptrVal(p.ScreenName),
			"avatarUrl":  ptrVal(p.AvatarURL),
		})
	}
	return out, nil
}

func (s *Server) listSpecialFollows(r *request) (any, error) {
	if s.orm == nil {
		return object{"follows": []object{}, "maxCount": maxSpecialFollows}, nil
	}
	ctx := r.Context()
	var rows []models.SpecialFollow
	if err := s.gdb(ctx).
		Model(&models.SpecialFollow{}).
		Where(map[string]any{"owner_user_id": r.owner}).
		Clauses(clause.OrderBy{Columns: []clause.OrderByColumn{
			{Column: clause.Column{Name: "created_at"}, Desc: true},
			{Column: clause.Column{Name: "uid"}, Desc: false},
		}}).
		Find(&rows).Error; err != nil {
		return nil, err
	}
	out, err := enrichSpecialFollowObjects(ctx, s.orm, rows)
	if err != nil {
		return nil, err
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

	ctx := r.Context()
	var createdObj object
	err = s.txGorm(ctx, func(tx *gorm.DB) error {
		var count int64
		if err := tx.Model(&models.SpecialFollow{}).
			Where(map[string]any{"owner_user_id": r.owner}).
			Count(&count).Error; err != nil {
			return err
		}
		if count >= maxSpecialFollows {
			return apiError{400, "TOO_MANY_SPECIAL_FOLLOWS", "At most 200 special follow users are allowed"}
		}
		var dup int64
		if err := tx.Model(&models.SpecialFollow{}).
			Where(map[string]any{"owner_user_id": r.owner, "uid": uid}).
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
		if err := tx.Select("owner_user_id", "uid", "alias", "enabled", "created_at", "updated_at").Create(&row).Error; err != nil {
			if constraint(err, "") {
				return apiError{409, "DUPLICATE_SPECIAL_FOLLOW", "User UID is already in special follows"}
			}
			return err
		}
		objs, err := enrichSpecialFollowObjects(ctx, tx, []models.SpecialFollow{row})
		if err != nil {
			return err
		}
		createdObj = objs[0]
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.invalidateSpecialFollowCache(r.owner)
	s.invalidateMessageFilterCache(r.owner)
	return object{"follow": createdObj}, nil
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

	ctx := r.Context()
	var updatedObj object
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		scope := map[string]any{"owner_user_id": r.owner, "uid": uid}
		res := tx.Model(&models.SpecialFollow{}).Where(scope).Updates(updates)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return apiError{404, "SPECIAL_FOLLOW_NOT_FOUND", "Special follow not found"}
		}
		var row models.SpecialFollow
		if err := tx.Model(&models.SpecialFollow{}).Where(scope).Take(&row).Error; err != nil {
			return err
		}
		objs, err := enrichSpecialFollowObjects(ctx, tx, []models.SpecialFollow{row})
		if err != nil {
			return err
		}
		updatedObj = objs[0]
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.invalidateSpecialFollowCache(r.owner)
	s.invalidateMessageFilterCache(r.owner)
	return object{"follow": updatedObj}, nil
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
		Where(map[string]any{"owner_user_id": r.owner, "uid": uid}).
		Delete(&models.SpecialFollow{})
	if res.Error != nil {
		return nil, res.Error
	}
	s.invalidateSpecialFollowCache(r.owner)
	s.invalidateMessageFilterCache(r.owner)
	return object{"ok": true, "deleted": res.RowsAffected}, nil
}

func (s *Server) markSpecialFollowRead(r *request) (any, error) {
	db := s.gdb(r.Context())
	receipt := models.SpecialFollowRead{
		OwnerUserID: r.owner,
		AccountID:   r.PathValue("accountId"),
		GroupID:     r.PathValue("groupId"),
		MessageID:   txt(r.body["messageId"]),
	}
	enabledFollows := db.Session(&gorm.Session{NewDB: true}).
		Model(&models.SpecialFollow{}).
		Select("uid").
		Where(map[string]any{"owner_user_id": r.owner, "enabled": true})
	var message models.Message
	err := db.Model(&models.Message{}).
		Select("message_id").
		Where(map[string]any{
			"account_id": receipt.AccountID,
			"group_id":   receipt.GroupID,
			"message_id": receipt.MessageID,
			"is_deleted": 0,
			"is_system":  0,
		}).
		Where("sender_uid IN (?)", enabledFollows).
		Where("EXISTS (?)", ownerAccountExistsSubq(db, r.owner, "messages.account_id")).
		Take(&message).Error
	if isNotFound(err) {
		return nil, apiError{404, "MESSAGE_NOT_FOUND", "Special-follow message not found"}
	}
	if err != nil {
		return nil, err
	}
	if err := db.Clauses(clause.OnConflict{DoNothing: true}).Create(&receipt).Error; err != nil {
		return nil, err
	}
	return object{"ok": true}, nil
}

func excludeReadSpecialFollows(db *gorm.DB, query *gorm.DB, owner, table string) *gorm.DB {
	prefix := table
	if prefix == "" {
		prefix = "messages"
	}
	reads := db.Session(&gorm.Session{NewDB: true}).
		Model(&models.SpecialFollowRead{}).
		Select("1").
		Where("special_follow_reads.owner_user_id = ?", owner).
		Where("special_follow_reads.account_id = " + prefix + ".account_id AND special_follow_reads.group_id = " + prefix + ".group_id AND special_follow_reads.message_id = " + prefix + ".message_id")
	return query.Where("NOT EXISTS (?)", reads)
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
			Where("m.account_id = ? AND m.group_id = ? AND m.is_deleted = 0 AND m.is_system = 0 AND char_length(m.sender_uid) <= 128 AND m.sender_uid IN ?", a, g, followUIDs)
		q = applyMessageFilterToGorm(q, filterCfg, "m")
		q = excludeReadSpecialFollows(db, q, r.owner, "m")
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
		return object{"followUids": []string{}, "byGroup": object{}, "items": []object{}}, nil
	}
	followUIDs := sortedFollowUIDs(followMap)
	filterCfg := s.loadMessageFilterConfig(ctx, r.owner)
	accountID := jsvalue.Trim(r.q.Get("accountId"))
	db := s.gdb(ctx)

	q := db.
		Table("messages AS m").
		Joins("JOIN groups AS g ON g.account_id = m.account_id AND g.group_id = m.group_id").
		Joins("JOIN accounts AS a ON a.account_id = m.account_id").
		Joins("LEFT JOIN group_read_positions AS rp ON rp.owner_user_id = a.owner_user_id AND rp.account_id = m.account_id AND rp.group_id = m.group_id").
		Where("a.owner_user_id = ? AND m.is_deleted = 0 AND m.is_system = 0 AND char_length(m.sender_uid) <= 128 AND m.sender_uid IN ?", r.owner, followUIDs)
	if accountID != "" {
		q = q.Where("m.account_id = ?", accountID)
	}
	q = applyMessageFilterToGorm(q, filterCfg, "m")
	q = excludeReadSpecialFollows(db, q, r.owner, "m")
	q = q.Where("(rp.message_id IS NULL OR (COALESCE(m.message_time, 0) >= COALESCE(rp.message_time, 0) AND (COALESCE(m.message_time, 0), " + models.MessageIDOrder + ", m.message_id) > (COALESCE(rp.message_time, -1), " + models.MessageIDOrderFor("rp.message_id") + ", rp.message_id)))")

	type summaryRow struct {
		AccountID   string `gorm:"column:account_id"`
		GroupID     string `gorm:"column:group_id"`
		UnreadCount int64  `gorm:"column:unread_count"`
	}
	var scanned []summaryRow
	if err := q.Select("m.account_id, m.group_id, COUNT(*) AS unread_count").
		Group("m.account_id, m.group_id").
		Clauses(clause.OrderBy{Columns: []clause.OrderByColumn{
			{Column: clause.Column{Table: "m", Name: "account_id"}},
			{Column: clause.Column{Table: "m", Name: "group_id"}},
		}}).
		Scan(&scanned).Error; err != nil {
		return nil, err
	}

	byGroup := object{}
	items := make([]object, 0, len(scanned))
	for _, row := range scanned {
		if row.UnreadCount <= 0 {
			continue
		}
		items = append(items, object{
			"accountId": row.AccountID,
			"groupId":   row.GroupID,
			"count":     row.UnreadCount,
		})
		if prev, exists := byGroup[row.GroupID].(object); exists {
			prevCount, _ := prev["count"].(int64)
			prev["count"] = prevCount + row.UnreadCount
			continue
		}
		byGroup[row.GroupID] = object{
			"accountId": row.AccountID,
			"groupId":   row.GroupID,
			"count":     row.UnreadCount,
		}
	}
	return object{
		"followUids": followUIDs,
		"byGroup":    byGroup,
		"items":      items,
	}, nil
}
