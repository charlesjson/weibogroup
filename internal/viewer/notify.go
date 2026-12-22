package viewer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"net/http"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
	"weibogroup/internal/pgnotify"
)

func (s *Server) registerNotificationWrites() {
	s.registerMonitor()
	for _, resource := range []string{"targets", "rules"} {
		group := "notification-" + resource
		fn := s.notifyTargets
		if resource == "rules" {
			fn = s.notifyRules
		}
		for _, method := range []string{"GET", "POST"} {
			s.route(group, method, "/api/admin/"+resource, fn)
		}
		for _, method := range []string{"PATCH", "DELETE"} {
			s.route(group, method, "/api/admin/"+resource+"/{id}", fn)
		}
	}
	s.route("notification-targets", "POST", "/api/admin/targets/parse", s.parseNotifyTargets)
	s.route("notification-rules", "POST", "/api/admin/rules/batch", s.notifyRules)
	s.route("notification-rules", "POST", "/api/admin/rules/import", s.importNotifyRules)
	s.route("notification-rules", "GET", "/api/admin/rules/{id}/hits", s.notifyRules)
}
func camelObject(v object) object {
	out := object{}
	for k, value := range v {
		parts := strings.Split(k, "_")
		for i := 1; i < len(parts); i++ {
			if parts[i] != "" {
				parts[i] = strings.ToUpper(parts[i][:1]) + parts[i][1:]
			}
		}
		out[strings.Join(parts, "")] = value
	}
	return out
}
func camelObjects(rows []object) []object {
	for i, row := range rows {
		rows[i] = camelObject(row)
	}
	return rows
}
func notifyFailure(r *request, status int, message string) (any, error) {
	r.status = status
	return object{"ok": false, "error": message}, nil
}
func enabledInt(v any) int {
	switch x := v.(type) {
	case bool:
		if !x {
			return 0
		}
	case int:
		if x == 0 {
			return 0
		}
	case int64:
		if x == 0 {
			return 0
		}
	case float64:
		if x == 0 {
			return 0
		}
	case string:
		if x == "0" || strings.EqualFold(x, "false") {
			return 0
		}
	}
	return 1
}
func parseJSONOrFallback(raw string, fallback any) any {
	if strings.TrimSpace(raw) == "" {
		return fallback
	}
	var out any
	if err := json.Unmarshal([]byte(raw), &out); err != nil {
		return fallback
	}
	return out
}

func defaultText(v any, fallback string) string {
	if t := txt(v); t != "" {
		return t
	}
	return fallback
}

func notifyFilterGorm(q *gorm.DB, r *request, column string) *gorm.DB {
	q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: column + "owner_user_id"}, Value: r.owner})
	if p := r.q.Get("platform"); p != "" {
		q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: column + "platform"}, Value: p})
	}
	if v := r.q.Get("enabled"); v != "" {
		n := 0
		if v == "1" || v == "true" {
			n = 1
		}
		q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: column + "enabled"}, Value: n})
	}
	return q
}

func parsePositiveInt32(raw string) (int64, bool) {
	n, err := strconv.ParseInt(raw, 10, 32)
	if err != nil || n < 1 {
		return 0, false
	}
	return n, true
}

func parsePositiveInt32Any(v any) (int, bool) {
	switch x := v.(type) {
	case int:
		return x, x >= 1 && x <= math.MaxInt32
	case int32:
		return int(x), x >= 1
	case int64:
		return int(x), x >= 1 && x <= math.MaxInt32
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) || math.Trunc(x) != x || x < 1 || x > math.MaxInt32 {
			return 0, false
		}
		return int(x), true
	case json.Number:
		n, ok := parsePositiveInt32(x.String())
		return int(n), ok
	case string:
		n, ok := parsePositiveInt32(strings.TrimSpace(x))
		return int(n), ok
	default:
		return 0, false
	}
}

func (s *Server) notifyTargets(r *request) (any, error) {
	ctx := r.Context()
	db := s.gdb(ctx)
	if r.routeMethod == "GET" {
		q := notifyFilterGorm(db.Model(&models.PushTarget{}), r, "")
		if c := r.q.Get("channelId"); c != "" {
			cid, ok := parsePositiveInt32(c)
			if !ok {
				return nil, apiError{400, "INVALID_REQUEST", "channelId 必须是正整数"}
			}
			q = q.Where("channel_config_id = ?", cid)
		}
		if sQ := jsvalue.Trim(r.q.Get("q")); sQ != "" {
			pat := like(sQ)
			q = q.Where("chat_id ILIKE ? OR display_name ILIKE ? OR username ILIKE ?", pat, pat, pat)
		}
		q = q.Order("platform, channel_config_id, chat_id").
			Limit(r.num("limit", 2147483647)).
			Offset(r.num("offset", 0))
		rows, err := gormRows(db, q)
		return object{"targets": camelObjects(rows)}, err
	}
	if r.Method == "PATCH" || r.Method == "DELETE" {
		id, ok := parsePositiveInt32(r.PathValue("id"))
		if !ok {
			return nil, apiError{404, "TARGET_NOT_FOUND", "推送目标不存在"}
		}
		var rowsAffected int64
		var err error
		if r.Method == "DELETE" {
			res := db.Where("id = ? AND owner_user_id = ?", id, r.owner).Delete(&models.PushTarget{})
			rowsAffected, err = res.RowsAffected, res.Error
		} else {
			updates := map[string]any{"updated_at": time.Now().Unix()}
			for key, col := range map[string]string{"chatId": "chat_id", "chatType": "chat_type", "displayName": "display_name", "username": "username", "source": "source", "enabled": "enabled"} {
				if v, ok := r.body[key]; ok {
					if key == "enabled" {
						updates[col] = enabledInt(v)
					} else {
						updates[col] = txt(v)
					}
				}
			}
			res := db.Model(&models.PushTarget{}).Where("id = ? AND owner_user_id = ?", id, r.owner).Updates(updates)
			rowsAffected, err = res.RowsAffected, res.Error
		}
		if err != nil {
			return nil, err
		}
		if rowsAffected == 0 {
			return nil, apiError{404, "TARGET_NOT_FOUND", "推送目标不存在"}
		}
		return object{"ok": true}, nil
	}
	platform := defaultText(r.body["platform"], "telegram")
	channel := r.body["channelConfigId"]
	if channel == nil {
		channel = r.body["channelId"]
	}
	channelID, okCh := parsePositiveInt32Any(channel)
	if !okCh {
		return notifyFailure(r, 404, "渠道不存在")
	}
	if platform == "telegram" && (txt(r.body["chatType"]) == "" || txt(r.body["displayName"]) == "") {
		if bot, e := gormRow(db, db.Model(&models.TelegramBot{}).Where("owner_user_id = ? AND id = ?", r.owner, channelID)); e == nil {
			metadata := telegramTargetMetadata(ctx, bot, txt(r.body["chatId"]))
			for key, value := range metadata {
				if txt(r.body[key]) == "" {
					r.body[key] = value
				}
			}
		}
	}
	var id int
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		var cnt int64
		var cntQ *gorm.DB
		if platform == "discord" {
			cntQ = tx.Model(&models.DiscordConfig{})
		} else {
			cntQ = tx.Model(&models.TelegramBot{})
		}
		if err := cntQ.Where("owner_user_id = ? AND id = ?", r.owner, channelID).Count(&cnt).Error; err != nil {
			return err
		}
		if cnt == 0 {
			return errNotifyChannel
		}
		now := time.Now().Unix()
		pt := models.PushTarget{
			OwnerUserID:     r.owner,
			Platform:        platform,
			ChannelConfigID: channelID,
			ChatID:          txt(r.body["chatId"]),
			ChatType:        txt(r.body["chatType"]),
			DisplayName:     txt(r.body["displayName"]),
			Username:        txt(r.body["username"]),
			Source:          targetSource(r.body),
			Enabled:         enabledInt(r.body["enabled"]),
			CreatedAt:       now,
			UpdatedAt:       now,
		}
		res := tx.Omit("id").Select("owner_user_id", "platform", "channel_config_id", "chat_id", "chat_type", "display_name", "username", "source", "enabled", "created_at", "updated_at").
			Clauses(clause.OnConflict{
				Columns: []clause.Column{{Name: "platform"}, {Name: "channel_config_id"}, {Name: "chat_id"}},
				DoUpdates: clause.Assignments(map[string]any{
					"chat_type":    gorm.Expr("COALESCE(NULLIF(excluded.chat_type, ''), push_targets.chat_type)"),
					"display_name": gorm.Expr("COALESCE(NULLIF(excluded.display_name, ''), push_targets.display_name)"),
					"username":     gorm.Expr("COALESCE(NULLIF(excluded.username, ''), push_targets.username)"),
					"source":       gorm.Expr("CASE WHEN push_targets.source = 'bot' THEN push_targets.source ELSE excluded.source END"),
					"enabled":      gorm.Expr("excluded.enabled"),
					"updated_at":   now,
				}),
				Where: clause.Where{Exprs: []clause.Expression{
					clause.Expr{SQL: "push_targets.owner_user_id = ?", Vars: []any{r.owner}},
				}},
			}).Create(&pt)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 || pt.ID == 0 {
			return gorm.ErrRecordNotFound
		}
		id = pt.ID
		return tx.Omit("id").Select("owner_user_id", "kind", "platform", "channel_config_id", "chat_id", "action", "created_at").Create(&models.ActivityLog{
			OwnerUserID:     r.owner,
			Kind:            "config",
			Platform:        platform,
			ChannelConfigID: pt.ChannelConfigID,
			ChatID:          pt.ChatID,
			Action:          "target.upsert",
			CreatedAt:       now,
		}).Error
	})
	if errors.Is(err, errNotifyChannel) {
		return notifyFailure(r, 404, "渠道不存在")
	}
	return object{"ok": true, "id": id}, err
}

var errNotifyChannel = errors.New("notification channel missing")
var errNotifyTarget = errors.New("推送目标不属于指定的平台和渠道")
var errNotifySource = errors.New("来源微博账户不属于当前用户")
var quietHourPattern = regexp.MustCompile(`^(?:[01][0-9]|2[0-3]):[0-5][0-9]$`)

type notifyValidationError struct {
	message string
}

func (e notifyValidationError) Error() string { return e.message }

func validateAdminRuleRegex(keywords []string) string {
	for _, keyword := range keywords {
		if len(utf16.Encode([]rune(keyword))) > 200 {
			return "正则规则不能超过 200 个字符"
		}
		if _, err := regexp.Compile(keyword); err != nil {
			return fmt.Sprintf("正则表达式无效（%s）：%v", keyword, err)
		}
	}
	return ""
}

func validatePushStrategyQuietHours(raw any) string {
	if raw == nil {
		return ""
	}
	p := obj(raw)
	if p == nil {
		return ""
	}
	rawFrom, hasFrom := p["silentFrom"]
	rawTo, hasTo := p["silentTo"]
	if hasFrom && rawFrom != nil {
		if _, ok := rawFrom.(string); !ok {
			return "免打扰开始时间（silentFrom）格式无效，请使用 HH:MM（00:00-23:59）"
		}
	}
	if hasTo && rawTo != nil {
		if _, ok := rawTo.(string); !ok {
			return "免打扰结束时间（silentTo）格式无效，请使用 HH:MM（00:00-23:59）"
		}
	}
	from := strings.TrimSpace(txt(rawFrom))
	to := strings.TrimSpace(txt(rawTo))
	if (from == "") != (to == "") {
		return "免打扰开始时间（silentFrom）和结束时间（silentTo）必须同时填写或同时留空"
	}
	if from != "" && !quietHourPattern.MatchString(from) {
		return "免打扰开始时间（silentFrom）格式无效，请使用 HH:MM（00:00-23:59）"
	}
	if to != "" && !quietHourPattern.MatchString(to) {
		return "免打扰结束时间（silentTo）格式无效，请使用 HH:MM（00:00-23:59）"
	}
	return ""
}

func validateAdminRuleDraft(draft object) string {
	if txt(draft["matchType"]) == "regex" {
		if msg := validateAdminRuleRegex(splitNotifyList(draft["keywords"])); msg != "" {
			return msg
		}
	}
	if msg := validatePushStrategyQuietHours(draft["pushStrategy"]); msg != "" {
		return msg
	}
	if destinations, ok := draft["destinations"].([]any); ok {
		for _, entry := range destinations {
			if d := obj(entry); d != nil {
				if msg := validatePushStrategyQuietHours(d["pushStrategy"]); msg != "" {
					return msg
				}
			}
		}
	}
	return ""
}

func targetSource(body object) string {
	if value, ok := body["source"]; ok {
		return txt(value)
	}
	return "manual"
}
func notifyString(value any) string {
	switch v := value.(type) {
	case nil:
		return "null"
	case string:
		return v
	case float64, bool:
		return string(jsonBytes(v))
	case object:
		return "[object Object]"
	case []any:
		parts := make([]string, len(v))
		for i, item := range v {
			if item != nil {
				parts[i] = notifyString(item)
			}
		}
		return strings.Join(parts, ",")
	}
	return fmt.Sprint(value)
}
func nullableNotifyString(value any) string {
	if value == nil {
		return ""
	}
	return notifyString(value)
}

func splitNotifyList(v any) []string {
	values := []any{}
	switch x := v.(type) {
	case []any:
		values = x
	case []string:
		for _, s := range x {
			values = append(values, s)
		}
	case string:
		for _, s := range strings.FieldsFunc(x, func(r rune) bool { return r == '\n' || r == ',' }) {
			values = append(values, s)
		}
	}
	out := []string{}
	for _, v := range values {
		if s := jsvalue.Trim(notifyString(v)); s != "" {
			out = append(out, s)
		}
	}
	return out
}

var ingestSources = map[string]bool{"realtime": true, "latest-poll": true, "startup": true, "catchup": true, "backfill": true, "manual-history": true, "viewer-sync": true, "viewer-older": true}

var monitorMessageTypes = map[string]bool{
	"red_envelope": true,
	"image":        true,
	"video":        true,
	"file":         true,
	"audio":        true,
	"link":         true,
	"weibo_status": true,
	"emoticon":     true,
	"text":         true,
	"system":       true,
	"recall":       true,
}

func normalizeMonitorMessageTypes(v any) ([]string, string) {
	items := splitNotifyList(v)
	out := make([]string, 0, len(items))
	seen := make(map[string]bool, len(items))
	for _, raw := range items {
		t := strings.ToLower(jsvalue.Trim(raw))
		if !monitorMessageTypes[t] {
			return nil, "不支持的消息类型：" + raw
		}
		if !seen[t] {
			seen[t] = true
			out = append(out, t)
		}
	}
	return out, ""
}

func normalizeRule(raw object, patch bool) (object, string) {
	out := object{}
	for k, v := range raw {
		out[k] = v
	}
	if _, exists := raw["name"]; !patch || exists {
		out["name"] = jsvalue.Trim(nullableNotifyString(raw["name"]))
	}
	for _, key := range []string{"keywords", "sourceAccounts", "sourceGroups", "sourceSenderUids", "sourceSenderNames"} {
		if _, exists := raw[key]; !patch || exists {
			out[key] = splitNotifyList(raw[key])
		}
	}
	message := ""
	if _, exists := raw["messageTypes"]; !patch || exists {
		types, typeErr := normalizeMonitorMessageTypes(raw["messageTypes"])
		if typeErr != "" {
			message = typeErr
		} else {
			out["messageTypes"] = types
		}
	}
	match := "contains"
	if value, exists := raw["matchType"]; exists && value != nil && value != "" {
		text, ok := value.(string)
		if ok && (text == "contains" || text == "exact" || text == "regex") {
			match = text
		} else if message == "" {
			message = "matchType 只能是 contains / exact / regex"
		}
	} else if patch {
		delete(out, "matchType")
	}
	if !patch {
		out["matchType"] = match
	}
	if message == "" && match == "regex" {
		for _, keyword := range splitNotifyList(out["keywords"]) {
			if len(utf16.Encode([]rune(keyword))) > 200 {
				message = "正则规则不能超过 200 个字符"
				break
			}
		}
	}
	if message == "" && !patch && len(splitNotifyList(out["keywords"]))+len(splitNotifyList(out["messageTypes"]))+len(splitNotifyList(out["sourceSenderUids"]))+len(splitNotifyList(out["sourceSenderNames"])) == 0 {
		message = "关键词、消息类型与发送者过滤不能同时为空"
	}
	if _, exists := raw["ingestSources"]; !patch || exists {
		sources := []string{"realtime", "latest-poll"}
		if patch {
			sources = []string{}
		}
		if values, ok := raw["ingestSources"].([]any); ok {
			sources = []string{}
			seen := map[string]bool{}
			for _, v := range values {
				source := notifyString(v)
				if ingestSources[source] && !seen[source] {
					sources = append(sources, source)
					seen[source] = true
				}
			}
		}
		out["ingestSources"] = sources
		if message == "" && len(sources) == 0 {
			message = "至少需要选择一个消息来源"
		}
	}
	if !patch {
		out["template"] = nullableNotifyString(raw["template"])
		switch raw["pushStrategy"].(type) {
		case object, []any:
			out["pushStrategy"] = raw["pushStrategy"]
		default:
			out["pushStrategy"] = object{}
		}
		out["enabled"] = raw["enabled"] != false && raw["enabled"] != float64(0) && raw["enabled"] != "0"
	}
	return out, message
}

func (s *Server) notifyRules(r *request) (any, error) {
	ctx := r.Context()
	db := s.gdb(ctx)
	if r.routeMethod == "GET" && strings.HasSuffix(r.URL.Path, "/hits") {
		ruleID, ok := parsePositiveInt32(r.PathValue("id"))
		if !ok {
			return nil, apiError{404, "RULE_NOT_FOUND", "监控规则不存在"}
		}
		q := db.Table("rule_hits AS h").
			Joins("JOIN monitor_rules AS r ON r.id = h.rule_id").
			Where("r.owner_user_id = ? AND h.rule_id = ?", r.owner, ruleID).
			Select("h.id, h.account_id, h.group_id, h.message_id, h.matched_keyword, h.message_time, h.sender_uid, h.sender_name, h.created_at").
			Order("h.created_at DESC, h.id DESC").
			Limit(r.num("limit", 20))
		rows, err := gormRows(db, q)
		return object{"hits": camelObjects(rows), "ruleId": int(ruleID)}, err
	}
	if r.routeMethod == "GET" {
		q := notifyFilterGorm(db.Model(&models.MonitorRule{}), r, "")
		if r.filterRuleID > 0 {
			q = q.Where("monitor_rules.id = ?", r.filterRuleID)
		}
		if c := r.q.Get("channelId"); c != "" {
			cid, ok := parsePositiveInt32(c)
			if !ok {
				return nil, apiError{400, "INVALID_REQUEST", "channelId 必须是正整数"}
			}
			sub := db.Session(&gorm.Session{NewDB: true}).Model(&models.MonitorRuleDestination{}).
				Select("1").
				Joins("JOIN push_targets AS t ON t.id = monitor_rule_destinations.target_id").
				Where("monitor_rule_destinations.rule_id = monitor_rules.id AND t.channel_config_id = ?", cid)
			q = q.Where("EXISTS (?)", sub)
		}
		if c := r.q.Get("targetId"); c != "" {
			tid, ok := parsePositiveInt32(c)
			if !ok {
				return nil, apiError{400, "INVALID_REQUEST", "targetId 必须是正整数"}
			}
			sub := db.Session(&gorm.Session{NewDB: true}).Model(&models.MonitorRuleDestination{}).
				Select("1").
				Where("monitor_rule_destinations.rule_id = monitor_rules.id AND monitor_rule_destinations.target_id = ?", tid)
			q = q.Where("EXISTS (?)", sub)
		}
		if sQ := jsvalue.Trim(r.q.Get("q")); sQ != "" {
			pat := like(sQ)
			sub := db.Session(&gorm.Session{NewDB: true}).Model(&models.MonitorRuleDestination{}).
				Select("1").
				Joins("JOIN push_targets AS t ON t.id = monitor_rule_destinations.target_id").
				Where("monitor_rule_destinations.rule_id = monitor_rules.id AND t.chat_id ILIKE ?", pat)
			q = q.Where("monitor_rules.name ILIKE ? OR monitor_rules.keywords::text ILIKE ? OR EXISTS (?)", pat, pat, sub)
		}
		var rules []models.MonitorRule
		if err := q.Order("monitor_rules.created_at DESC, monitor_rules.id DESC").
			Limit(r.num("limit", 200)).
			Offset(r.num("offset", 0)).
			Find(&rules).Error; err != nil {
			return nil, err
		}
		ruleIDs := make([]int, len(rules))
		for i, rule := range rules {
			ruleIDs[i] = rule.ID
		}
		hitCountByRule := make(map[int]int64, len(rules))
		destsByRule := make(map[int][]object, len(rules))
		if len(ruleIDs) > 0 {
			type ruleHitCount struct {
				RuleID   int   `gorm:"column:rule_id"`
				HitCount int64 `gorm:"column:hit_count"`
			}
			var hitCounts []ruleHitCount
			if err := db.Model(&models.RuleHit{}).
				Select("rule_id, COUNT(*) AS hit_count").
				Where("rule_id IN ?", ruleIDs).
				Group("rule_id").
				Scan(&hitCounts).Error; err != nil {
				return nil, err
			}
			for _, hc := range hitCounts {
				hitCountByRule[hc.RuleID] = hc.HitCount
			}
			type ruleDestRow struct {
				ID              int    `gorm:"column:id"`
				RuleID          int    `gorm:"column:rule_id"`
				TargetID        int    `gorm:"column:target_id"`
				Platform        string `gorm:"column:platform"`
				ChannelConfigID int    `gorm:"column:channel_config_id"`
				TargetChat      string `gorm:"column:target_chat"`
				TargetEnabled   int    `gorm:"column:target_enabled"`
				Enabled         int    `gorm:"column:enabled"`
				Template        string `gorm:"column:template"`
				PushStrategy    string `gorm:"column:push_strategy"`
			}
			var destRows []ruleDestRow
			if err := db.Model(&models.MonitorRuleDestination{}).
				Select(`monitor_rule_destinations.id, monitor_rule_destinations.rule_id, monitor_rule_destinations.target_id,
					monitor_rule_destinations.platform, t.channel_config_id, t.chat_id AS target_chat,
					t.enabled AS target_enabled, monitor_rule_destinations.enabled, monitor_rule_destinations.template,
					monitor_rule_destinations.push_strategy`).
				Joins("JOIN push_targets AS t ON t.id = monitor_rule_destinations.target_id").
				Where("monitor_rule_destinations.rule_id IN ?", ruleIDs).
				Order("t.channel_config_id ASC, t.chat_id ASC, monitor_rule_destinations.id ASC").
				Scan(&destRows).Error; err != nil {
				return nil, err
			}
			for _, d := range destRows {
				destsByRule[d.RuleID] = append(destsByRule[d.RuleID], object{
					"id":              d.ID,
					"targetId":        d.TargetID,
					"platform":        d.Platform,
					"channelConfigId": d.ChannelConfigID,
					"targetChat":      d.TargetChat,
					"targetEnabled":   d.TargetEnabled,
					"enabled":         d.Enabled,
					"template":        d.Template,
					"pushStrategy":    parseJSONOrFallback(d.PushStrategy, object{}),
				})
			}
		}
		out := make([]object, 0, len(rules))
		for _, rule := range rules {
			dests := destsByRule[rule.ID]
			if dests == nil {
				dests = []object{}
			}
			out = append(out, object{
				"id":                rule.ID,
				"ownerUserId":       rule.OwnerUserID,
				"platform":          rule.Platform,
				"name":              rule.Name,
				"keywords":          parseJSONOrFallback(rule.Keywords, []any{}),
				"matchType":         rule.MatchType,
				"messageTypes":      parseJSONOrFallback(rule.MessageTypes, []any{}),
				"sourceAccounts":    parseJSONOrFallback(rule.SourceAccounts, []any{}),
				"sourceGroups":      parseJSONOrFallback(rule.SourceGroups, []any{}),
				"sourceSenderUids":  parseJSONOrFallback(rule.SourceSenderUIDs, []any{}),
				"sourceSenderNames": parseJSONOrFallback(rule.SourceSenderNames, []any{}),
				"ingestSources":     parseJSONOrFallback(rule.IngestSources, []any{}),
				"enabled":           rule.Enabled,
				"createdBy":         rule.CreatedBy,
				"createdAt":         rule.CreatedAt,
				"updatedAt":         rule.UpdatedAt,
				"hitCount":          hitCountByRule[rule.ID],
				"destinations":      dests,
			})
		}
		return object{"rules": out}, nil
	}
	if strings.HasSuffix(r.URL.Path, "/batch") {
		rawIDs, _ := r.body["ids"].([]any)
		seen := make(map[int]struct{}, len(rawIDs))
		ruleIDs := make([]int, 0, len(rawIDs))
		for _, raw := range rawIDs {
			if n, ok := number(raw); ok && n > 0 && n == float64(int(n)) {
				id := int(n)
				if _, dup := seen[id]; !dup {
					seen[id] = struct{}{}
					ruleIDs = append(ruleIDs, id)
				}
			}
		}
		if len(ruleIDs) > 0 {
			mutated := false
			switch r.body["action"] {
			case "delete":
				if err := db.Where("owner_user_id = ? AND id IN ?", r.owner, ruleIDs).Delete(&models.MonitorRule{}).Error; err != nil {
					return nil, err
				}
				mutated = true
			case "enable":
				if err := db.Model(&models.MonitorRule{}).
					Where("owner_user_id = ? AND id IN ?", r.owner, ruleIDs).
					Updates(map[string]any{"enabled": 1, "updated_at": time.Now().Unix()}).Error; err != nil {
					return nil, err
				}
				mutated = true
			case "disable":
				if err := db.Model(&models.MonitorRule{}).
					Where("owner_user_id = ? AND id IN ?", r.owner, ruleIDs).
					Updates(map[string]any{"enabled": 0, "updated_at": time.Now().Unix()}).Error; err != nil {
					return nil, err
				}
				mutated = true
			}
			if mutated {
				pgnotify.Notify(ctx, db, pgnotify.ChannelMonitorRules)
			}
		}
		return object{"ok": true}, nil
	}
	if r.Method == "DELETE" {
		id, ok := parsePositiveInt32(r.PathValue("id"))
		if !ok {
			return nil, apiError{404, "RULE_NOT_FOUND", "监控规则不存在"}
		}
		res := db.Where("id = ? AND owner_user_id = ?", id, r.owner).Delete(&models.MonitorRule{})
		if res.Error != nil {
			return nil, res.Error
		}
		if res.RowsAffected == 0 {
			return nil, apiError{404, "RULE_NOT_FOUND", "监控规则不存在"}
		}
		pgnotify.Notify(ctx, db, pgnotify.ChannelMonitorRules)
		return object{"ok": true}, nil
	}
	patch := r.Method == "PATCH"
	draft, message := normalizeRule(r.body, patch)
	if message == "" {
		message = validateAdminRuleDraft(draft)
	}
	if message != "" {
		return notifyFailure(r, 400, message)
	}
	id := 0
	if patch {
		id64, ok := parsePositiveInt32(r.PathValue("id"))
		if !ok {
			return nil, apiError{404, "RULE_NOT_FOUND", "监控规则不存在"}
		}
		id = int(id64)
	}
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		var err error
		id, err = writeNotifyRule(ctx, tx, r.owner, id, draft)
		return err
	})
	var valErr notifyValidationError
	if errors.As(err, &valErr) {
		return notifyFailure(r, 400, valErr.Error())
	}
	if errors.Is(err, errNotifyTarget) || errors.Is(err, errNotifySource) {
		return notifyFailure(r, 400, err.Error())
	}
	if isNotFound(err) {
		return nil, apiError{404, "RULE_NOT_FOUND", "监控规则不存在"}
	}
	result := object{"ok": true}
	if !patch {
		result["id"] = id
	}
	return result, err
}

func writeNotifyRule(ctx context.Context, tx *gorm.DB, owner string, id int, draft object, origin ...string) (int, error) {
	patch := id != 0
	platform := defaultText(draft["platform"], "telegram")
	if patch {
		var current models.MonitorRule
		err := tx.WithContext(ctx).Clauses(clause.Locking{Strength: "UPDATE"}).
			Select("platform, match_type, keywords, message_types, source_sender_uids, source_sender_names").
			Where("id = ? AND owner_user_id = ?", id, owner).
			Take(&current).Error
		if err != nil {
			return 0, err
		}
		platform = current.Platform
		if draft["keywords"] != nil || draft["messageTypes"] != nil || draft["sourceSenderUids"] != nil || draft["sourceSenderNames"] != nil {
			n := 0
			storedCols := map[string]string{
				"keywords":          current.Keywords,
				"messageTypes":      current.MessageTypes,
				"sourceSenderUids":  current.SourceSenderUIDs,
				"sourceSenderNames": current.SourceSenderNames,
			}
			for key, fallback := range storedCols {
				v, ok := draft[key]
				if !ok {
					var rawVal any
					if fallback != "" {
						_ = json.Unmarshal([]byte(fallback), &rawVal)
					}
					v = rawVal
				}
				n += len(splitNotifyList(v))
			}
			if n == 0 {
				return 0, notifyValidationError{message: "关键词、消息类型与发送者过滤不能同时为空"}
			}
		}
		isAPIOrigin := len(origin) == 1 && origin[0] == "api"
		if !isAPIOrigin && (draft["matchType"] != nil || draft["keywords"] != nil) {
			effectiveMatchType := current.MatchType
			if mt := txt(draft["matchType"]); mt != "" {
				effectiveMatchType = mt
			}
			if effectiveMatchType == "regex" {
				var effectiveKeywords any
				if v, ok := draft["keywords"]; ok {
					effectiveKeywords = v
				} else if current.Keywords != "" {
					_ = json.Unmarshal([]byte(current.Keywords), &effectiveKeywords)
				}
				if msg := validateAdminRuleRegex(splitNotifyList(effectiveKeywords)); msg != "" {
					return 0, notifyValidationError{message: msg}
				}
			}
		}
	}
	if accounts := splitNotifyList(draft["sourceAccounts"]); len(accounts) > 0 {
		var n int64
		if err := tx.WithContext(ctx).Model(&models.Account{}).
			Where("owner_user_id = ? AND account_id IN ?", owner, accounts).
			Distinct("account_id").
			Count(&n).Error; err != nil {
			return 0, err
		}
		unique := map[string]bool{}
		for _, a := range accounts {
			unique[a] = true
		}
		if n != int64(len(unique)) {
			return 0, errNotifySource
		}
	}
	replace := !patch || draft["destinations"] != nil || draft["targetIds"] != nil || draft["targetId"] != nil
	destinations := []object{}
	ids := []int{}
	if replace {
		if entries, ok := draft["destinations"].([]any); ok {
			for _, v := range entries {
				entry, _ := v.(map[string]any)
				destinations = append(destinations, entry)
			}
		} else if targets, ok := draft["targetIds"].([]any); ok {
			for _, v := range targets {
				destinations = append(destinations, object{"targetId": v})
			}
		} else if draft["targetId"] != nil {
			destinations = append(destinations, object{"targetId": draft["targetId"]})
		}
		if len(destinations) == 0 {
			return 0, notifyValidationError{message: "at least one notification destination is required"}
		}
		by := make(map[int]int, len(destinations))
		dedup := make([]object, 0, len(destinations))
		for _, d := range destinations {
			target, ok := parsePositiveInt32Any(d["targetId"])
			if !ok {
				return 0, notifyValidationError{message: "targetId must be a positive integer"}
			}
			if i, ok := by[target]; ok {
				dedup[i] = d
			} else {
				by[target] = len(dedup)
				dedup = append(dedup, d)
				ids = append(ids, target)
			}
		}
		channel := draft["channelConfigId"]
		if channel == nil {
			channel = draft["channelId"]
		}
		if patch {
			channel = nil
		}
		tq := tx.WithContext(ctx).Model(&models.PushTarget{}).
			Where("id IN ? AND owner_user_id = ? AND platform = ?", ids, owner, platform)
		if channel != nil {
			channelID, ok := parsePositiveInt32Any(channel)
			if !ok {
				return 0, notifyValidationError{message: "channelId must be a positive integer"}
			}
			tq = tq.Where("channel_config_id = ?", channelID)
		}
		var cnt int64
		if err := tq.Count(&cnt).Error; err != nil {
			return 0, err
		}
		if cnt != int64(len(ids)) {
			return 0, errNotifyTarget
		}
		destinations = dedup
	}
	now := time.Now().Unix()
	if !patch {
		createdBy := "admin"
		if len(origin) == 1 && origin[0] == "api" {
			createdBy = "api"
		}
		rule := models.MonitorRule{
			OwnerUserID: owner,
			Platform:    platform,
			CreatedBy:   createdBy,
			CreatedAt:   now,
			UpdatedAt:   now,
		}
		selected := []string{"owner_user_id", "platform", "created_by", "created_at", "updated_at"}
		applyStr := func(key, col string, dst *string, asJSON bool) {
			if v, ok := draft[key]; ok {
				if asJSON {
					*dst = string(jsonBytes(v))
				} else {
					*dst = txt(v)
				}
				selected = append(selected, col)
			}
		}
		applyStr("name", "name", &rule.Name, false)
		applyStr("keywords", "keywords", &rule.Keywords, true)
		applyStr("matchType", "match_type", &rule.MatchType, false)
		applyStr("messageTypes", "message_types", &rule.MessageTypes, true)
		applyStr("sourceAccounts", "source_accounts", &rule.SourceAccounts, true)
		applyStr("sourceGroups", "source_groups", &rule.SourceGroups, true)
		applyStr("sourceSenderUids", "source_sender_uids", &rule.SourceSenderUIDs, true)
		applyStr("sourceSenderNames", "source_sender_names", &rule.SourceSenderNames, true)
		applyStr("ingestSources", "ingest_sources", &rule.IngestSources, true)
		if v, ok := draft["enabled"]; ok {
			rule.Enabled = enabledInt(v)
			selected = append(selected, "enabled")
		}
		if err := tx.WithContext(ctx).Select(selected).Create(&rule).Error; err != nil {
			return 0, err
		}
		id = rule.ID
	} else {
		rulePatchCols := []struct {
			key, col string
			asJSON   bool
		}{
			{"name", "name", false},
			{"keywords", "keywords", true},
			{"matchType", "match_type", false},
			{"messageTypes", "message_types", true},
			{"sourceAccounts", "source_accounts", true},
			{"sourceGroups", "source_groups", true},
			{"sourceSenderUids", "source_sender_uids", true},
			{"sourceSenderNames", "source_sender_names", true},
			{"ingestSources", "ingest_sources", true},
		}
		fieldsMap := map[string]any{"updated_at": now}
		for _, f := range rulePatchCols {
			if value, ok := draft[f.key]; ok {
				if f.asJSON {
					fieldsMap[f.col] = string(jsonBytes(value))
				} else {
					fieldsMap[f.col] = txt(value)
				}
			}
		}
		if value, ok := draft["enabled"]; ok {
			fieldsMap["enabled"] = enabledInt(value)
		}
		if err := tx.WithContext(ctx).Model(&models.MonitorRule{}).
			Where("owner_user_id = ? AND platform = ? AND id = ?", owner, platform, id).
			Updates(fieldsMap).Error; err != nil {
			return 0, err
		}
	}
	if replace {
		if patch {
			delQ := tx.WithContext(ctx).Where("rule_id = ?", id)
			if len(ids) > 0 {
				delQ = delQ.Where("target_id NOT IN ?", ids)
			}
			if err := delQ.Delete(&models.MonitorRuleDestination{}).Error; err != nil {
				return 0, err
			}
		}
		for _, d := range destinations {
			template, hasTemplate := d["template"]
			if !hasTemplate {
				template, hasTemplate = draft["template"]
			}
			strategy, hasStrategy := d["pushStrategy"]
			if !hasStrategy {
				strategy, hasStrategy = draft["pushStrategy"]
			}
			enabled, hasEnabled := d["enabled"]
			if strategy == nil {
				strategy = object{}
			}
			if template == nil {
				template = ""
			}
			tNum, _ := number(d["targetId"])
			dest := models.MonitorRuleDestination{
				OwnerUserID:      owner,
				Platform:         platform,
				RuleID:           id,
				TargetID:         int(tNum),
				Template:         txt(template),
				PushStrategyJSON: string(jsonBytes(strategy)),
				Enabled:          enabledInt(enabled),
				CreatedAt:        now,
				UpdatedAt:        now,
			}
			doUpdates := map[string]any{"updated_at": now}
			if hasTemplate {
				doUpdates["template"] = gorm.Expr("excluded.template")
			}
			if hasStrategy {
				doUpdates["push_strategy"] = gorm.Expr("excluded.push_strategy")
			}
			if hasEnabled {
				doUpdates["enabled"] = gorm.Expr("excluded.enabled")
			}
			if err := tx.WithContext(ctx).Omit("id").Select("owner_user_id", "platform", "rule_id", "target_id", "template", "push_strategy", "enabled", "created_at", "updated_at").
				Clauses(clause.OnConflict{
					Columns:   []clause.Column{{Name: "rule_id"}, {Name: "target_id"}},
					DoUpdates: clause.Assignments(doUpdates),
				}).Create(&dest).Error; err != nil {
				return 0, err
			}
		}
	} else {
		_, hasTemplate := draft["template"]
		_, hasStrategy := draft["pushStrategy"]
		if hasTemplate || hasStrategy {
			destUpdates := map[string]any{"updated_at": now}
			if hasTemplate {
				destUpdates["template"] = txt(draft["template"])
			}
			if hasStrategy {
				strategy := draft["pushStrategy"]
				if strategy == nil {
					strategy = object{}
				}
				destUpdates["push_strategy"] = string(jsonBytes(strategy))
			}
			if err := tx.WithContext(ctx).Model(&models.MonitorRuleDestination{}).Where("rule_id = ?", id).Updates(destUpdates).Error; err != nil {
				return 0, err
			}
		}
	}
	pgnotify.Notify(ctx, tx, pgnotify.ChannelMonitorRules)
	return id, nil
}

func telegramTargetMetadata(parent context.Context, bot object, chat string) object {
	token := txt(bot["bot_token"])
	if token == "" || strings.TrimSpace(chat) == "" {
		return nil
	}
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	proxyPort, _ := notifyIntVal(bot["proxy_port"])
	client, err := newNotifyProxyHTTPClient(
		txt(bot["proxy_type"]),
		txt(bot["proxy_host"]),
		int(proxyPort),
		txt(bot["proxy_username"]),
		txt(bot["proxy_password"]),
	)
	if err != nil {
		return nil
	}
	defer client.CloseIdleConnections()
	base, err := notifyBaseURL(txt(bot["api_root"]), defaultTelegramAPIRoot)
	if err != nil {
		return nil
	}
	endpoint := base + "/bot" + token + "/getChat"
	req, e := http.NewRequestWithContext(ctx, "POST", endpoint, strings.NewReader(string(jsonBytes(object{"chat_id": chat}))))
	if e != nil {
		return nil
	}
	req.Header.Set("Content-Type", "application/json")
	res, e := client.Do(req)
	if e != nil {
		return nil
	}
	defer res.Body.Close()
	data, e := io.ReadAll(io.LimitReader(res.Body, 1024*1024))
	if e != nil {
		return nil
	}
	var response object
	if json.Unmarshal(data, &response) != nil || response["ok"] != true {
		return nil
	}
	result, _ := response["result"].(map[string]any)
	display := txt(result["title"])
	if display == "" {
		display = strings.TrimSpace(txt(result["first_name"]) + " " + txt(result["last_name"]))
	}
	if display == "" {
		display = txt(result["username"])
	}
	return object{"chatType": txt(result["type"]), "displayName": display, "username": txt(result["username"])}
}
