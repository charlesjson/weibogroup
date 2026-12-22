package main

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"html"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	tgmodels "github.com/go-telegram/bot/models"
	"gorm.io/gorm"

	"weibogroup/internal/models"
	"weibogroup/internal/pgnotify"
)

const rulesPageSize = 8

type chatRule struct {
	id, dest, destCount, enabled, destEnabled int
	name, mode, template                      string
	lists                                     map[string][]string
}

func (r chatRule) effectiveEnabled() bool {
	return r.enabled == 1 && r.destEnabled == 1
}

type chatRuleRow struct {
	ID           int    `gorm:"column:id"`
	DestID       int    `gorm:"column:dest_id"`
	DestCount    int    `gorm:"column:dest_count"`
	Enabled      int    `gorm:"column:enabled"`
	DestEnabled  int    `gorm:"column:dest_enabled"`
	Name         string `gorm:"column:name"`
	MatchType    string `gorm:"column:match_type"`
	Template     string `gorm:"column:template"`
	Keywords     []byte `gorm:"column:keywords"`
	MessageTypes []byte `gorm:"column:message_types"`
	Accounts     []byte `gorm:"column:source_accounts"`
	Groups       []byte `gorm:"column:source_groups"`
	Senders      []byte `gorm:"column:source_sender_uids"`
	SenderNames  []byte `gorm:"column:source_sender_names"`
}

func (s scope) chatRulesBaseQuery(ctx context.Context, tx *gorm.DB) *gorm.DB {
	return tx.WithContext(ctx).Table("monitor_rules AS r").
		Joins("JOIN monitor_rule_destinations AS d ON d.rule_id = r.id").
		Joins("JOIN push_targets AS t ON t.id = d.target_id").
		Where("r.owner_user_id = ? AND d.platform = ? AND t.channel_config_id = ? AND t.chat_id = ?",
			s.bot.Owner, s.bot.platform(), s.bot.ID, s.chatID)
}

func (s scope) chatRulesSelect(tx *gorm.DB) *gorm.DB {
	destCountSub := tx.Session(&gorm.Session{NewDB: true}).
		Model(&models.MonitorRuleDestination{}).
		Select("count(*)").
		Where("monitor_rule_destinations.rule_id = r.id")
	return tx.Select(
		"r.id, d.id AS dest_id, (?) AS dest_count, r.enabled, d.enabled AS dest_enabled, r.name, r.match_type, d.template, r.keywords, r.message_types, r.source_accounts, r.source_groups, r.source_sender_uids, r.source_sender_names",
		destCountSub,
	)
}

func decodeChatRuleRow(row chatRuleRow) (chatRule, error) {
	r := chatRule{
		id:          row.ID,
		dest:        row.DestID,
		destCount:   row.DestCount,
		enabled:     row.Enabled,
		destEnabled: row.DestEnabled,
		name:        row.Name,
		mode:        row.MatchType,
		template:    row.Template,
		lists:       make(map[string][]string, 6),
	}
	blobs := [6][]byte{row.Keywords, row.MessageTypes, row.Accounts, row.Groups, row.Senders, row.SenderNames}
	for i, k := range [6]string{"keywords", "types", "accounts", "groups", "senders", "sendernames"} {
		var values []string
		if len(bytes.TrimSpace(blobs[i])) > 0 {
			if err := json.Unmarshal(blobs[i], &values); err != nil {
				return chatRule{}, err
			}
		}
		r.lists[k] = values
	}
	return r, nil
}

func (s scope) rules(ctx context.Context, tx *gorm.DB) ([]chatRule, error) {
	var rows []chatRuleRow
	err := s.chatRulesSelect(s.chatRulesBaseQuery(ctx, tx)).
		Order("r.created_at DESC, r.id DESC").
		Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	rules := make([]chatRule, 0, len(rows))
	for _, row := range rows {
		r, err := decodeChatRuleRow(row)
		if err != nil {
			return nil, err
		}
		rules = append(rules, r)
	}
	return rules, nil
}

func (s scope) ruleByID(ctx context.Context, tx *gorm.DB, ruleID int) (*chatRule, error) {
	var rows []chatRuleRow
	err := s.chatRulesSelect(s.chatRulesBaseQuery(ctx, tx)).
		Where("r.id = ?", ruleID).
		Limit(1).
		Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	if len(rows) == 0 {
		return nil, nil
	}
	r, err := decodeChatRuleRow(rows[0])
	if err != nil {
		return nil, err
	}
	return &r, nil
}

func (s scope) ruleCounts(ctx context.Context, tx *gorm.DB) (enabled, total int, err error) {
	var row struct {
		Enabled int `gorm:"column:enabled_count"`
		Total   int `gorm:"column:total_count"`
	}
	err = s.chatRulesBaseQuery(ctx, tx).
		Select("coalesce(sum(CASE WHEN r.enabled = 1 AND d.enabled = 1 THEN 1 ELSE 0 END), 0)::int AS enabled_count, count(*)::int AS total_count").
		Scan(&row).Error
	return row.Enabled, row.Total, err
}

func (s scope) ruleIDs(ctx context.Context, tx *gorm.DB) ([]int, error) {
	var ids []int
	err := s.chatRulesBaseQuery(ctx, tx).
		Order("r.created_at DESC, r.id DESC").
		Pluck("r.id", &ids).Error
	return ids, err
}

func (s scope) join(v []string) string {
	if s.isEnglish() {
		return strings.Join(v, ", ")
	}
	return strings.Join(v, "、")
}

func list(s string) []string {
	out := []string{}
	for _, x := range strings.FieldsFunc(s, func(r rune) bool {
		return r == ',' || r == '\n' || r == '，' || r == '、'
	}) {
		if x = strings.TrimSpace(x); x != "" {
			out = append(out, x)
		}
	}
	return out
}

func validateRegexPatterns(patterns []string, s scope) (string, bool) {
	for _, k := range patterns {
		if len(utf16.Encode([]rune(k))) > 200 {
			return s.text("command.setRule.regexTooLong", "max", 200), false
		}
		if _, err := regexp.Compile(k); err != nil {
			return s.text("command.setRule.invalidRegex", "pattern", k, "error", err.Error()), false
		}
	}
	return "", true
}

func jsonArray(v []string) string { b, _ := json.Marshal(v); return string(b) }

var senderPattern = regexp.MustCompile(`^(\d+)(?:\s+([\s\S]+))?$`)
var addRuleMsgTypePattern = regexp.MustCompile(`(?i)(?:^|\s)msgtype:([^\s]+)`)

func parseAddRuleArgs(raw string) (keywords []string, msgTypes []string, badType string) {
	var rawTypes []string
	cleaned := addRuleMsgTypePattern.ReplaceAllStringFunc(raw, func(match string) string {
		trimmed := strings.TrimSpace(match)
		if len(trimmed) > 8 {
			rawTypes = append(rawTypes, list(trimmed[8:])...)
		}
		return " "
	})
	if len(rawTypes) > 0 {
		msgTypes, badType = normalizeTelegramMessageTypes(rawTypes)
		if badType != "" {
			return nil, nil, badType
		}
	}
	keywords = list(cleaned)
	return keywords, msgTypes, ""
}

func (s scope) addRule(ctx context.Context, tx *gorm.DB, cmd, arg string) (answer, error) {
	uid := ""
	senders := []string{}
	if cmd == "watchuser" {
		m := senderPattern.FindStringSubmatch(arg)
		if m == nil {
			return say(s.text("command.watchUser.usage")), nil
		}
		uid, arg = m[1], m[2]
		senders = append(senders, uid)
	}
	keywords, msgTypes, badType := parseAddRuleArgs(arg)
	if badType != "" {
		return say(s.text("command.setRule.invalidMessageType", "type", badType)), nil
	}
	if len(keywords) == 0 && len(msgTypes) == 0 && uid == "" {
		return say(s.text("command.addRule.usage")), nil
	}
	target, err := s.target(ctx, tx)
	if err != nil {
		return answer{}, err
	}
	name := s.join(keywords)
	if name == "" && len(msgTypes) > 0 {
		name = s.formatRuleTypes(msgTypes)
	} else if name != "" && len(msgTypes) > 0 {
		name = s.formatRuleTypes(msgTypes) + " · " + name
	}
	suffix := ""
	if uid != "" {
		if name != "" {
			suffix = " · " + name
		}
		name = uid + suffix
	}
	createdBy := "tg:" + s.userID
	if s.bot.platform() == "discord" {
		createdBy = "discord:" + s.userID
	}
	now := time.Now().Unix()
	rule := models.MonitorRule{
		OwnerUserID:      s.bot.Owner,
		Platform:         s.bot.platform(),
		Name:             name,
		Keywords:         jsonArray(keywords),
		MessageTypes:     jsonArray(msgTypes),
		SourceSenderUIDs: jsonArray(senders),
		Enabled:          1,
		CreatedBy:        createdBy,
		CreatedAt:        now,
		UpdatedAt:        now,
	}
	if err = tx.WithContext(ctx).Create(&rule).Error; err != nil {
		return answer{}, err
	}
	dest := models.MonitorRuleDestination{
		OwnerUserID: s.bot.Owner,
		Platform:    s.bot.platform(),
		RuleID:      rule.ID,
		TargetID:    target,
		Enabled:     1,
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	err = tx.WithContext(ctx).Create(&dest).Error
	if err == nil {
		pgnotify.Notify(ctx, tx, pgnotify.ChannelMonitorRules)
	}
	var a answer
	if uid != "" {
		a = say(s.text("command.watchUser.success", "id", rule.ID, "uid", uid, "keywords", suffix))
	} else {
		a = say(s.text("command.addRule.success", "id", rule.ID, "keywords", name))
	}
	if err == nil && s.isHTML() {
		a.buttons = [][]tgmodels.InlineKeyboardButton{{button(s.plain("telegram.alert.btnRule", "id", rule.ID), fmt.Sprintf("sr:%d", rule.ID))}}
	}
	return a, err
}

func button(text, data string) tgmodels.InlineKeyboardButton {
	return tgmodels.InlineKeyboardButton{Text: text, CallbackData: data}
}

func (s scope) formatRuleTypes(types []string) string {
	locale := "zh-CN"
	if s.isEnglish() {
		locale = "en"
	}
	return formatMessageTypes(types, locale, false)
}

func (s scope) rulesPage(rules []chatRule, page int) answer {
	if len(rules) == 0 {
		a := say(s.text("command.rules.empty"))
		if s.isHTML() {
			a.buttons = [][]tgmodels.InlineKeyboardButton{{button(s.plain("telegram.menu.btnBack"), "mn:home")}}
		}
		return a
	}
	totalPages := (len(rules) + rulesPageSize - 1) / rulesPageSize
	if page < 1 {
		page = 1
	}
	if page > totalPages {
		page = totalPages
	}
	start := (page - 1) * rulesPageSize
	end := min(start+rulesPageSize, len(rules))

	lines := []string{s.bold(s.plain("command.rules.title"))}
	if totalPages > 1 || s.isHTML() {
		lines = append(lines, s.text("command.rules.page", "page", page, "total", totalPages, "count", len(rules)))
	}
	var buttons [][]tgmodels.InlineKeyboardButton
	for _, r := range rules[start:end] {
		mark := "🔇"
		if r.effectiveEnabled() {
			mark = "✅"
		}
		displayName := r.name
		if displayName == "" {
			displayName = s.join(r.lists["keywords"])
		}
		if displayName == "" && len(r.lists["types"]) > 0 {
			displayName = s.formatRuleTypes(r.lists["types"])
		}
		lines = append(lines, fmt.Sprintf("#%d %s %s", r.id, mark, s.esc(displayName)))
		btnName := r.name
		if btnName == "" {
			btnName = s.plain("command.rules.unnamed")
		}
		buttons = append(buttons, []tgmodels.InlineKeyboardButton{button(fmt.Sprintf("#%d %s %s", r.id, truncate(btnName, 24), mark), fmt.Sprintf("sr:%d", r.id))})
	}
	if totalPages > 1 {
		var nav []tgmodels.InlineKeyboardButton
		if page > 1 {
			nav = append(nav, button(s.plain("command.rules.prevPage"), fmt.Sprintf("rl:%d", page-1)))
		}
		if page < totalPages {
			nav = append(nav, button(s.plain("command.rules.nextPage"), fmt.Sprintf("rl:%d", page+1)))
		}
		if len(nav) > 0 {
			buttons = append(buttons, nav)
		}
	}
	if s.isHTML() {
		buttons = append(buttons, []tgmodels.InlineKeyboardButton{button(s.plain("telegram.menu.btnBack"), "mn:home")})
	}
	return answer{text: strings.Join(lines, "\n"), buttons: buttons}
}

func (s scope) card(r chatRule) answer {
	statusKey := "enabled"
	if r.enabled == 0 {
		if r.destCount > 1 {
			statusKey = "globalMuted"
		} else {
			statusKey = "muted"
		}
	} else if r.destEnabled == 0 {
		statusKey = "destMuted"
	}
	prefix := fmt.Sprintf("sr:%d:", r.id)
	lines := []string{s.bold(fmt.Sprintf("📮 #%d %s", r.id, s.plain("command.rule."+statusKey)))}
	for _, x := range [][2]string{
		{"name", r.name},
		{"keywords", s.join(r.lists["keywords"])},
		{"types", s.formatRuleTypes(r.lists["types"])},
		{"match", s.plain("command.match." + r.mode)},
		{"accounts", s.join(r.lists["accounts"])},
		{"groups", s.join(r.lists["groups"])},
		{"senderUids", s.join(r.lists["senders"])},
		{"senderNames", s.join(r.lists["sendernames"])},
	} {
		v := x[1]
		if v == "" {
			v = s.plain("common.empty")
		}
		lines = append(lines, s.text("command.rule."+x[0], "value", truncate(v, 65)))
	}
	template := r.template
	if template == "" {
		template = s.plain("common.empty")
	}
	lines = append(lines,
		s.text("command.rule.destinations", "count", r.destCount),
		s.text("command.rule.template", "value", truncate(template, 65)),
	)

	var toggleRow []tgmodels.InlineKeyboardButton
	if r.destCount > 1 {
		if r.destEnabled == 1 {
			toggleRow = append(toggleRow, button(s.plain("command.rule.actionMuteHere"), prefix+"dmute"))
		} else {
			toggleRow = append(toggleRow, button(s.plain("command.rule.actionUnmuteHere"), prefix+"dunmute"))
		}
		if s.rank >= 3 {
			if r.enabled == 1 {
				toggleRow = append(toggleRow, button(s.plain("command.rule.actionMuteGlobal"), prefix+"mute"))
			} else {
				toggleRow = append(toggleRow, button(s.plain("command.rule.actionUnmuteGlobal"), prefix+"unmute"))
			}
		}
	} else {
		if r.effectiveEnabled() {
			toggleRow = append(toggleRow, button(s.plain("command.rule.actionMute"), prefix+"mute"))
		} else {
			toggleRow = append(toggleRow, button(s.plain("command.rule.actionUnmute"), prefix+"unmute"))
		}
	}

	row4 := []tgmodels.InlineKeyboardButton{button(s.plain("command.rule.editTemplate"), prefix+"template")}
	if s.rank >= 3 {
		row4 = append(row4, button(s.plain("command.rule.actionDelete"), prefix+"delask"))
	}

	buttons := [][]tgmodels.InlineKeyboardButton{
		toggleRow,
		{
			button(s.plain("command.rule.editKeywords"), prefix+"keywords"),
			button(s.plain("command.rule.editTypes"), prefix+"types"),
		},
		{
			button(s.plain("command.rule.editMatchType"), prefix+"matchtype"),
			button(s.plain("command.rule.editName"), prefix+"name"),
		},
		{
			button(s.plain("command.rule.editAccounts"), prefix+"accounts"),
			button(s.plain("command.rule.editGroups"), prefix+"groups"),
			button(s.plain("command.rule.editSenders"), prefix+"senders"),
		},
		row4,
		{
			button(s.plain("command.rule.actionBackList"), "rl:1"),
			button(s.plain("telegram.menu.btnBack"), "mn:home"),
		},
	}
	return answer{text: strings.Join(lines, "\n"), buttons: buttons}
}

func (s scope) fieldLabel(field string) string {
	label := map[string]string{"matchtype": "matchType", "sendernames": "senderNames"}[field]
	if label == "" {
		label = field
	}
	return s.plain("command.field." + label)
}

func (s scope) currentFieldValue(r chatRule, field string) string {
	switch field {
	case "name":
		return r.name
	case "matchtype":
		return s.plain("command.match." + r.mode)
	case "template":
		return r.template
	default:
		if vals, ok := r.lists[field]; ok {
			return s.join(vals)
		}
	}
	return ""
}

var telegramMessageTypeOrder = []string{
	"red_envelope",
	"image",
	"video",
	"file",
	"audio",
	"link",
	"weibo_status",
	"emoticon",
	"text",
	"system",
	"recall",
}

func (s scope) typesPicker(r chatRule) answer {
	locale := "zh-CN"
	if s.isEnglish() {
		locale = "en"
	}
	selected := make(map[string]bool, len(r.lists["types"]))
	for _, t := range r.lists["types"] {
		selected[t] = true
	}
	current := s.formatRuleTypes(r.lists["types"])
	if current == "" {
		current = s.plain("common.empty")
	}
	prefix := fmt.Sprintf("sr:%d:", r.id)
	var rows [][]tgmodels.InlineKeyboardButton
	var row []tgmodels.InlineKeyboardButton
	for _, mt := range telegramMessageTypeOrder {
		mark := "⬜ "
		if selected[mt] {
			mark = "✅ "
		}
		row = append(row, button(mark+messageTypeLabel(mt, locale), prefix+"toggletype:"+mt))
		if len(row) == 2 {
			rows = append(rows, row)
			row = nil
		}
	}
	if len(row) > 0 {
		rows = append(rows, row)
	}
	rows = append(rows, []tgmodels.InlineKeyboardButton{button(s.plain("command.rule.editBackBtn"), fmt.Sprintf("sr:%d", r.id))})
	return answer{
		text:    s.text("command.rule.typesPrompt", "id", r.id, "current", current),
		buttons: rows,
	}
}

var telegramMessageTypeAliases = map[string]string{
	"red_envelope": "red_envelope",
	"redenvelope":  "red_envelope",
	"hongbao":      "red_envelope",
	"红包":           "red_envelope",
	"image":        "image",
	"img":          "image",
	"图片":           "image",
	"video":        "video",
	"视频":           "video",
	"file":         "file",
	"文件":           "file",
	"audio":        "audio",
	"voice":        "audio",
	"语音":           "audio",
	"link":         "link",
	"url":          "link",
	"链接":           "link",
	"链接/卡片":        "link",
	"weibo_status": "weibo_status",
	"微博":           "weibo_status",
	"微博动态":         "weibo_status",
	"emoticon":     "emoticon",
	"emoji":        "emoticon",
	"表情":           "emoticon",
	"text":         "text",
	"文本":           "text",
	"system":       "system",
	"系统":           "system",
	"系统消息":         "system",
	"recall":       "recall",
	"撤回":           "recall",
	"撤回消息":         "recall",
}

func normalizeTelegramMessageTypes(rawValues []string) ([]string, string) {
	out := make([]string, 0, len(rawValues))
	seen := make(map[string]bool, len(rawValues))
	for _, raw := range rawValues {
		key := strings.ToLower(strings.TrimSpace(raw))
		canonical, ok := telegramMessageTypeAliases[key]
		if !ok {
			return nil, raw
		}
		if !seen[canonical] {
			seen[canonical] = true
			out = append(out, canonical)
		}
	}
	return out, ""
}

func (s scope) applyFieldUpdate(ctx context.Context, tx *gorm.DB, r *chatRule, field, value string) (oldVal, newVal, validationErr string, err error) {
	columns := map[string]string{
		"name":        "name",
		"keywords":    "keywords",
		"types":       "message_types",
		"matchtype":   "match_type",
		"accounts":    "source_accounts",
		"groups":      "source_groups",
		"senders":     "source_sender_uids",
		"sendernames": "source_sender_names",
		"template":    "template",
	}
	col := columns[field]
	if col == "" {
		return "", "", s.text("command.setRule.unknownField", "field", field, "usage", s.plain("command.setRule.usage", "fields", "name / keywords / types / matchtype / accounts / groups / senders / sendernames / template")), nil
	}
	if r.destCount > 1 && s.rank < 3 && field != "template" {
		return "", "", s.text("command.sharedRule.ownerOnly"), nil
	}

	nextMode := r.mode
	nextLists := map[string][]string{}
	for k, v := range r.lists {
		nextLists[k] = v
	}

	oldVal = r.name
	bound := value
	if _, ok := nextLists[field]; ok {
		oldVal = s.join(nextLists[field])
		items := list(value)
		if field == "types" {
			normalized, bad := normalizeTelegramMessageTypes(items)
			if bad != "" {
				return "", "", s.text("command.setRule.invalidMessageType", "type", bad), nil
			}
			items = normalized
		}
		nextLists[field] = items
		bound = jsonArray(nextLists[field])
	}
	if field == "matchtype" {
		if value != "contains" && value != "exact" && value != "regex" {
			return "", "", s.text("command.setRule.invalidMatchType"), nil
		}
		oldVal = r.mode
		nextMode = value
	}
	if (field == "keywords" || field == "matchtype") && nextMode == "regex" {
		if msg, ok := validateRegexPatterns(nextLists["keywords"], s); !ok {
			return "", "", msg, nil
		}
	}
	if len(nextLists["keywords"])+len(nextLists["types"])+len(nextLists["senders"])+len(nextLists["sendernames"]) == 0 {
		return "", "", s.text("command.addRule.usage"), nil
	}
	if field == "accounts" && len(nextLists[field]) > 0 {
		var existing []string
		if err = tx.WithContext(ctx).Model(&models.Account{}).
			Where("owner_user_id = ? AND account_id IN ?", s.bot.Owner, nextLists[field]).
			Pluck("account_id", &existing).Error; err != nil {
			return "", "", "", err
		}
		found := make(map[string]struct{}, len(existing))
		for _, a := range existing {
			found[a] = struct{}{}
		}
		for _, a := range nextLists[field] {
			if _, ok := found[a]; !ok {
				return "", "", s.text("command.setRule.accountNotFound", "account", a), nil
			}
		}
	}
	if field == "template" {
		oldVal = r.template
		err = tx.WithContext(ctx).Model(&models.MonitorRuleDestination{}).
			Where("id = ? AND owner_user_id = ?", r.dest, s.bot.Owner).
			Updates(map[string]any{"template": value, "updated_at": models.NowEpochExpr()}).Error
		if err == nil {
			r.template = value
		}
	} else {
		err = tx.WithContext(ctx).Model(&models.MonitorRule{}).
			Where("id = ? AND owner_user_id = ?", r.id, s.bot.Owner).
			Updates(map[string]any{col: bound, "updated_at": models.NowEpochExpr()}).Error
		if err == nil {
			r.mode = nextMode
			r.lists = nextLists
			if field == "name" {
				r.name = value
			}
		}
	}
	if err == nil {
		pgnotify.Notify(ctx, tx, pgnotify.ChannelMonitorRules)
	}
	newVal = value
	if _, ok := r.lists[field]; ok {
		newVal = s.join(r.lists[field])
	}
	return oldVal, newVal, "", err
}

func (s scope) setDestinationEnabled(ctx context.Context, tx *gorm.DB, destID, enabled int) error {
	err := tx.WithContext(ctx).Model(&models.MonitorRuleDestination{}).
		Where("id = ? AND owner_user_id = ?", destID, s.bot.Owner).
		Updates(map[string]any{"enabled": enabled, "updated_at": models.NowEpochExpr()}).Error
	if err == nil {
		pgnotify.Notify(ctx, tx, pgnotify.ChannelMonitorRules)
	}
	return err
}

var setfield = regexp.MustCompile(`^(\d+)\s+(\S+)\s+([\s\S]+)$`)

func (w *worker) ruleCommand(ctx context.Context, tx *gorm.DB, s scope, cmd, arg, action string, _ int64) (answer, error) {
	if cmd == "addrule" || cmd == "watchuser" {
		return s.addRule(ctx, tx, cmd, arg)
	}
	if cmd == "recent" {
		return w.recentAnswer(ctx, tx, s, arg)
	}
	if cmd == "status" {
		return w.statusAnswer(ctx, tx, s)
	}
	if cmd == "stats" {
		ruleIDs, err := s.ruleIDs(ctx, tx)
		if err != nil {
			return answer{}, err
		}
		return w.statsAnswer(ctx, tx, s, arg, ruleIDs)
	}
	if cmd == "rules" {
		rules, err := s.rules(ctx, tx)
		if err != nil {
			return answer{}, err
		}
		page, _ := strconv.Atoi(strings.TrimSpace(arg))
		return s.rulesPage(rules, page), nil
	}
	if cmd == "pendingedit" {
		edit, ok := w.getPendingEdit(s.bot.ID, s.chatID, s.userID)
		if !ok {
			return answer{}, nil
		}
		r, err := s.ruleByID(ctx, tx, edit.ruleID)
		if err != nil {
			return answer{}, err
		}
		if r == nil {
			w.clearPendingEdit(s.bot.ID, s.chatID, s.userID)
			return say(s.text("command.rule.notFound", "id", edit.ruleID)), nil
		}
		val := strings.TrimSpace(arg)
		if val == "-" {
			val = ""
		}
		_, _, validationErr, err := s.applyFieldUpdate(ctx, tx, r, edit.field, val)
		if err != nil {
			return answer{}, err
		}
		if validationErr != "" {
			prefix := fmt.Sprintf("sr:%d:", r.id)
			return answer{
				text: validationErr,
				buttons: [][]tgmodels.InlineKeyboardButton{{
					button(s.plain("command.rule.editCancelBtn"), prefix+"cancel"),
					button(s.plain("command.rule.editBackBtn"), fmt.Sprintf("sr:%d", r.id)),
				}},
			}, nil
		}
		w.clearPendingEdit(s.bot.ID, s.chatID, s.userID)
		card := s.card(*r)
		card.text = s.text("command.setRule.updated", "id", r.id, "field", s.fieldLabel(edit.field)) + "\n\n" + card.text
		return card, nil
	}

	field, value := "", ""
	if cmd == "setrule" {
		m := setfield.FindStringSubmatch(arg)
		if m == nil {
			return say(s.text("command.setRule.usage", "fields", "name / keywords / types / matchtype / accounts / groups / senders / sendernames / template")), nil
		}
		arg, field, value = m[1], strings.ToLower(m[2]), strings.TrimSpace(m[3])
		if value == "-" {
			value = ""
		}
	}
	key, _ := strconv.Atoi(arg)
	if key <= 0 {
		if cmd == "delrule" {
			return say(s.text("command.delete.usage")), nil
		}
		return say(s.text("command.toggle.usage", "command", cmd)), nil
	}
	r, err := s.ruleByID(ctx, tx, key)
	if err != nil {
		return answer{}, err
	}
	if r == nil {
		if s.isCallback {
			return toastAlert(s.plain("command.rule.notFound", "id", key)), nil
		}
		return say(s.text("command.rule.notFound", "id", key)), nil
	}

	// Handle alert quick-action callbacks (keep original alert intact!).
	if cmd == "alertcard" {
		a := s.card(*r)
		a.sendNew = true
		return a, nil
	}
	if cmd == "alertmute" {
		if r.destCount > 1 {
			err = s.setDestinationEnabled(ctx, tx, r.dest, 0)
			return toastAlert(s.plain("command.toggle.destMuted", "id", key)), err
		}
		err = tx.WithContext(ctx).Model(&models.MonitorRule{}).
			Where("id = ? AND owner_user_id = ?", key, s.bot.Owner).
			Updates(map[string]any{"enabled": 0, "updated_at": models.NowEpochExpr()}).Error
		if err == nil {
			pgnotify.Notify(ctx, tx, pgnotify.ChannelMonitorRules)
		}
		return toastAlert(s.plain("command.toggle.muted", "id", key)), err
	}

	// Handle inline card actions.
	if cmd == "card" {
		switch {
		case action == "":
			return s.card(*r), nil
		case action == "cancel":
			w.clearPendingEdit(s.bot.ID, s.chatID, s.userID)
			a := s.card(*r)
			a.callback = s.plain("command.callback.cancelled")
			return a, nil
		case action == "types":
			if r.destCount > 1 && s.rank < 3 {
				return toastAlert(s.plain("command.sharedRule.ownerOnly")), nil
			}
			return s.typesPicker(*r), nil
		case strings.HasPrefix(action, "toggletype:"):
			if r.destCount > 1 && s.rank < 3 {
				return toastAlert(s.plain("command.sharedRule.ownerOnly")), nil
			}
			rawType := strings.TrimPrefix(action, "toggletype:")
			normalized, bad := normalizeTelegramMessageTypes([]string{rawType})
			if bad != "" || len(normalized) != 1 {
				return toastAlert(s.plain("command.setRule.invalidMessageType", "type", rawType)), nil
			}
			targetType := normalized[0]
			selected := make(map[string]bool, len(r.lists["types"]))
			for _, cur := range r.lists["types"] {
				selected[cur] = true
			}
			if selected[targetType] {
				delete(selected, targetType)
			} else {
				selected[targetType] = true
			}
			nextTypes := make([]string, 0, len(selected))
			for _, mt := range telegramMessageTypeOrder {
				if selected[mt] {
					nextTypes = append(nextTypes, mt)
				}
			}
			if len(nextTypes) == 0 && len(r.lists["keywords"]) == 0 && len(r.lists["senders"]) == 0 && len(r.lists["sendernames"]) == 0 {
				return toastAlert(s.plain("command.rule.cannotClearLastCondition")), nil
			}
			_, _, validationErr, err := s.applyFieldUpdate(ctx, tx, r, "types", strings.Join(nextTypes, ","))
			if err != nil {
				return answer{}, err
			}
			if validationErr != "" {
				return toastAlert(html.UnescapeString(simpleHTMLTag.ReplaceAllString(validationErr, ""))), nil
			}
			a := s.typesPicker(*r)
			a.callback = s.plain("command.callback.updated")
			return a, nil
		case action == "matchtype":
			if r.destCount > 1 && s.rank < 3 {
				return toastAlert(s.plain("command.sharedRule.ownerOnly")), nil
			}
			prefix := fmt.Sprintf("sr:%d:", r.id)
			mtBtn := func(mt string) tgmodels.InlineKeyboardButton {
				lbl := s.plain("command.match." + mt)
				if r.mode == mt {
					lbl += " ✓"
				}
				return button(lbl, prefix+"setmt:"+mt)
			}
			return answer{
				text: s.text("command.rule.matchTypePrompt", "id", r.id, "current", s.plain("command.match."+r.mode)),
				buttons: [][]tgmodels.InlineKeyboardButton{
					{mtBtn("contains"), mtBtn("exact"), mtBtn("regex")},
					{button(s.plain("command.rule.editBackBtn"), fmt.Sprintf("sr:%d", r.id))},
				},
			}, nil
		case strings.HasPrefix(action, "setmt:"):
			mt := strings.TrimPrefix(action, "setmt:")
			_, _, validationErr, err := s.applyFieldUpdate(ctx, tx, r, "matchtype", mt)
			if err != nil {
				return answer{}, err
			}
			if validationErr != "" {
				return toastAlert(html.UnescapeString(simpleHTMLTag.ReplaceAllString(validationErr, ""))), nil
			}
			a := s.card(*r)
			a.callback = s.plain("command.callback.updated")
			return a, nil
		case action == "keywords" || action == "name" || action == "accounts" || action == "groups" || action == "template" || action == "senders" || action == "sendernames":
			if r.destCount > 1 && s.rank < 3 && action != "template" {
				return toastAlert(s.plain("command.sharedRule.ownerOnly")), nil
			}
			w.setPendingEdit(s.bot.ID, s.chatID, s.userID, pendingEdit{
				ruleID:    r.id,
				field:     action,
				expiresAt: time.Now().Add(5 * time.Minute),
			})
			cur := s.currentFieldValue(*r, action)
			if cur == "" {
				cur = s.plain("common.empty")
			}
			fallbackCmd := fmt.Sprintf("/setrule %d %s <value>", r.id, action)
			prefix := fmt.Sprintf("sr:%d:", r.id)
			return answer{
				text: s.text("command.rule.editPrompt",
					"id", r.id,
					"field", s.fieldLabel(action),
					"current", truncate(cur, 120),
					"cmd", rawHTML(s.code(fallbackCmd)),
				),
				buttons: [][]tgmodels.InlineKeyboardButton{{
					button(s.plain("command.rule.editCancelBtn"), prefix+"cancel"),
					button(s.plain("command.rule.editBackBtn"), fmt.Sprintf("sr:%d", r.id)),
				}},
			}, nil
		case action == "delask":
			ruleName := r.name
			if ruleName == "" {
				ruleName = s.plain("command.rules.unnamed")
			}
			prefix := fmt.Sprintf("sr:%d:", r.id)
			return answer{
				text: s.text("command.rule.deleteConfirmTitle", "id", r.id, "name", ruleName),
				buttons: [][]tgmodels.InlineKeyboardButton{{
					button(s.plain("command.rule.deleteConfirmBtn"), prefix+"delok"),
					button(s.plain("command.rule.deleteCancelBtn"), fmt.Sprintf("sr:%d", r.id)),
				}},
			}, nil
		case action == "delok":
			if err = tx.WithContext(ctx).Where("id = ? AND owner_user_id = ?", key, s.bot.Owner).Delete(&models.MonitorRule{}).Error; err != nil {
				return answer{}, err
			}
			pgnotify.Notify(ctx, tx, pgnotify.ChannelMonitorRules)
			return answer{
				text:     s.text("command.delete.success", "id", key),
				callback: s.plain("command.callback.deleted"),
				buttons:  [][]tgmodels.InlineKeyboardButton{{button(s.plain("command.rule.actionBackList"), "rl:1")}},
			}, nil
		case action == "dmute" || action == "dunmute":
			destEnabled := 1
			cbKey := "unmuted"
			if action == "dmute" {
				destEnabled = 0
				cbKey = "muted"
			}
			if err = s.setDestinationEnabled(ctx, tx, r.dest, destEnabled); err != nil {
				return answer{}, err
			}
			r.destEnabled = destEnabled
			a := s.card(*r)
			a.callback = s.plain("command.callback." + cbKey)
			return a, nil
		}
	}

	// Mute / Unmute (slash command or card global mute/unmute).
	if cmd == "mute" || cmd == "unmute" || (cmd == "card" && (action == "mute" || action == "unmute")) {
		wantMute := cmd == "mute" || action == "mute"
		// For shared rules, admins mute/unmute this chat's destination without needing owner rights.
		if r.destCount > 1 && s.rank < 3 {
			destEnabled := 1
			msgKey, cbKey := "destUnmuted", "unmuted"
			if wantMute {
				destEnabled = 0
				msgKey, cbKey = "destMuted", "muted"
			} else if r.enabled == 0 {
				msgKey = "destUnmutedGlobalOff"
			}
			err = s.setDestinationEnabled(ctx, tx, r.dest, destEnabled)
			r.destEnabled = destEnabled
			if cmd == "card" {
				a := s.card(*r)
				a.callback = s.plain("command.callback." + cbKey)
				return a, err
			}
			return say(s.text("command.toggle."+msgKey, "id", key)), err
		}
		newEnabled := 1
		k := "unmuted"
		if wantMute {
			newEnabled = 0
			k = "muted"
		}
		if err = tx.WithContext(ctx).Model(&models.MonitorRule{}).
			Where("id = ? AND owner_user_id = ?", key, s.bot.Owner).
			Updates(map[string]any{"enabled": newEnabled, "updated_at": models.NowEpochExpr()}).Error; err != nil {
			return answer{}, err
		}
		pgnotify.Notify(ctx, tx, pgnotify.ChannelMonitorRules)
		r.enabled = newEnabled
		// When unmuting a single-dest rule, also ensure its destination is enabled.
		if !wantMute && r.destCount <= 1 && r.destEnabled == 0 {
			if err = s.setDestinationEnabled(ctx, tx, r.dest, 1); err != nil {
				return answer{}, err
			}
			r.destEnabled = 1
		}
		if cmd == "card" {
			a := s.card(*r)
			a.callback = s.plain("command.callback." + k)
			return a, nil
		}
		return say(s.text("command.toggle."+k, "id", key)), nil
	}

	if cmd == "delrule" {
		if r.destCount > 1 && s.rank < 3 {
			return say(s.text("command.sharedRule.ownerOnly")), nil
		}
		err = tx.WithContext(ctx).Where("id = ? AND owner_user_id = ?", key, s.bot.Owner).Delete(&models.MonitorRule{}).Error
		if err == nil {
			pgnotify.Notify(ctx, tx, pgnotify.ChannelMonitorRules)
		}
		return say(s.text("command.delete.success", "id", key)), err
	}

	// /setrule
	oldVal, newVal, validationErr, err := s.applyFieldUpdate(ctx, tx, r, field, value)
	if err != nil {
		return answer{}, err
	}
	if validationErr != "" {
		return say(validationErr), nil
	}
	if oldVal == "" {
		oldVal = s.plain("common.empty")
	}
	if newVal == "" {
		newVal = s.plain("common.empty")
	}
	return say(strings.Join([]string{
		s.text("command.setRule.updated", "id", key, "field", s.fieldLabel(field)),
		s.text("command.setRule.oldValue", "value", oldVal),
		s.text("command.setRule.newValue", "value", newVal),
	}, "\n")), nil
}

func (w *worker) stats(ctx context.Context, tx *gorm.DB, s scope, cmd, arg string, rules []chatRule) (answer, error) {
	if cmd == "recent" {
		return w.recentAnswer(ctx, tx, s, arg)
	}
	if cmd == "status" {
		enabled := 0
		for _, r := range rules {
			if r.effectiveEnabled() {
				enabled++
			}
		}
		return w.statusAnswerWithCounts(ctx, tx, s, enabled, len(rules))
	}
	ruleIDs := make([]int, 0, len(rules))
	for _, r := range rules {
		ruleIDs = append(ruleIDs, r.id)
	}
	return w.statsAnswer(ctx, tx, s, arg, ruleIDs)
}

func (w *worker) statusAnswer(ctx context.Context, tx *gorm.DB, s scope) (answer, error) {
	if s.rank < 1 {
		return w.statusAnswerWithCounts(ctx, tx, s, 0, 0)
	}
	enabled, total, err := s.ruleCounts(ctx, tx)
	if err != nil {
		return answer{}, err
	}
	return w.statusAnswerWithCounts(ctx, tx, s, enabled, total)
}

func (w *worker) statusAnswerWithCounts(ctx context.Context, tx *gorm.DB, s scope, enabled, total int) (answer, error) {
	now := time.Now().In(w.zone)
	bindState := s.plain("command.status.unbound")
	if s.rank >= 1 {
		bindState = s.plain("command.status.bound")
	}
	lines := []string{
		s.bold(s.plain("command.status.title")),
		s.text("command.status.binding", "state", bindState, "role", s.roleLabel()),
		s.text("command.status.chatId", "chatId", rawHTML(s.code(s.chatID))),
	}
	if s.userID != "" {
		lines = append(lines, s.text("command.status.userId", "userId", rawHTML(s.code(s.userID))))
	}
	if s.rank >= 1 {
		var count int64
		startOfDay := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, w.zone).Unix()
		if err := tx.WithContext(ctx).Model(&models.PushJob{}).
			Where("owner_user_id = ? AND platform = ? AND channel_config_id = ? AND target_chat = ? AND created_at >= ?",
				s.bot.Owner, s.bot.platform(), s.bot.ID, s.chatID, startOfDay).
			Count(&count).Error; err != nil {
			return answer{}, err
		}
		lines = append(lines,
			s.text("command.status.rules", "enabled", enabled, "total", total),
			s.text("command.status.pushes", "count", count),
		)
		if s.bot.platform() == "telegram" {
			groupName, promptName, err := w.currentAIScopeNames(ctx, tx, s)
			if err != nil {
				return answer{}, err
			}
			if groupName == "" {
				groupName = s.plain("common.empty")
			}
			if promptName == "" {
				promptName = s.plain("common.empty")
			}
			lines = append(lines,
				s.text("command.status.aiGroup", "value", groupName),
				s.text("command.status.aiPrompt", "value", promptName),
			)
		}
	}
	a := say(strings.Join(lines, "\n"))
	if s.isHTML() && s.rank >= 1 {
		a.buttons = [][]tgmodels.InlineKeyboardButton{{button(s.plain("telegram.menu.btnBack"), "mn:home")}}
	}
	return a, nil
}

func (w *worker) recentAnswer(ctx context.Context, tx *gorm.DB, s scope, arg string) (answer, error) {
	n, _ := strconv.Atoi(strings.TrimSpace(arg))
	if strings.TrimSpace(arg) == "" {
		n = 5
	}
	n = min(10, max(1, n))
	var jobs []struct {
		ID        int64   `gorm:"column:id"`
		RuleID    *int    `gorm:"column:rule_id"`
		Status    string  `gorm:"column:status"`
		AlertJSON string  `gorm:"column:alert_json"`
		LastError *string `gorm:"column:last_error"`
		CreatedAt int64   `gorm:"column:created_at"`
	}
	if err := tx.WithContext(ctx).Model(&models.PushJob{}).
		Select("id, rule_id, status, alert_json, last_error, created_at").
		Where("owner_user_id = ? AND platform = ? AND channel_config_id = ? AND target_chat = ?",
			s.bot.Owner, s.bot.platform(), s.bot.ID, s.chatID).
		Order("created_at DESC, id DESC").
		Limit(n).
		Scan(&jobs).Error; err != nil {
		return answer{}, err
	}
	if len(jobs) == 0 {
		a := say(s.text("command.recent.empty"))
		if s.isHTML() {
			a.buttons = [][]tgmodels.InlineKeyboardButton{{button(s.plain("telegram.menu.btnBack"), "mn:home")}}
		}
		return a, nil
	}
	lines := []string{s.bold(s.plain("command.recent.title"))}
	for _, item := range jobs {
		label := s.plain("command.recent." + item.Status)
		if label == "" {
			label = item.Status
		}
		ts := time.Unix(item.CreatedAt, 0).In(w.zone).Format("01-02 15:04:05")
		summary := ""
		if meta, err := parseAlertMeta(item.AlertJSON); err == nil {
			var parts []string
			if item.RuleID != nil && *item.RuleID > 0 {
				parts = append(parts, fmt.Sprintf("R#%d", *item.RuleID))
			} else if meta.RuleID > 0 {
				parts = append(parts, fmt.Sprintf("R#%d", meta.RuleID))
			}
			if meta.Keywords != "" {
				parts = append(parts, truncate(meta.Keywords, 28))
			}
			if meta.Sender != "" {
				parts = append(parts, truncate(meta.Sender, 16))
			}
			if meta.Content != "" {
				snippet := strings.ReplaceAll(strings.TrimSpace(meta.Content), "\n", " ")
				parts = append(parts, truncate(snippet, 36))
			}
			if len(parts) > 0 {
				summary = " · " + s.esc(strings.Join(parts, " | "))
			}
		}
		line := fmt.Sprintf("#%d [%s] %s%s", item.ID, s.esc(label), ts, summary)
		if (item.Status == "failed" || item.Status == "dead") && item.LastError != nil && strings.TrimSpace(*item.LastError) != "" {
			line += "\n  └ " + s.esc(truncate(strings.TrimSpace(*item.LastError), 80))
		}
		lines = append(lines, line)
	}
	a := say(strings.Join(lines, "\n"))
	if s.isHTML() {
		a.buttons = [][]tgmodels.InlineKeyboardButton{{button(s.plain("telegram.menu.btnBack"), "mn:home")}}
	}
	return a, nil
}

func (w *worker) statsAnswer(ctx context.Context, tx *gorm.DB, s scope, arg string, ruleIDs []int) (answer, error) {
	now := time.Now().In(w.zone)
	days, _ := strconv.Atoi(number.FindString(arg))
	if arg == "" || number.FindString(arg) == "" {
		days = 7
	}
	days = min(30, max(1, days))
	since := now.Unix() - int64(days*86400)

	var hits int64
	if len(ruleIDs) > 0 {
		if err := tx.WithContext(ctx).Model(&models.RuleHit{}).
			Where("rule_id IN ? AND created_at >= ?", ruleIDs, since).
			Count(&hits).Error; err != nil {
			return answer{}, err
		}
	}

	var statusCounts []struct {
		Status string `gorm:"column:status"`
		Count  int    `gorm:"column:cnt"`
	}
	if err := tx.WithContext(ctx).Model(&models.PushJob{}).
		Select("status, count(*) AS cnt").
		Where("owner_user_id = ? AND platform = ? AND channel_config_id = ? AND target_chat = ? AND created_at >= ?",
			s.bot.Owner, s.bot.platform(), s.bot.ID, s.chatID, since).
		Group("status").
		Scan(&statusCounts).Error; err != nil {
		return answer{}, err
	}
	total, sent, failed := 0, 0, 0
	for _, row := range statusCounts {
		total += row.Count
		if row.Status == "sent" {
			sent += row.Count
		}
		if row.Status == "dead" || row.Status == "failed" {
			failed += row.Count
		}
	}
	a := say(strings.Join([]string{
		s.bold(s.plain("command.stats.title", "days", days)),
		s.text("command.stats.rules", "count", len(ruleIDs)),
		s.text("command.stats.hits", "count", hits),
		s.text("command.stats.pushes", "total", total, "sent", sent, "failed", failed),
	}, "\n"))
	if s.isHTML() {
		a.buttons = [][]tgmodels.InlineKeyboardButton{{button(s.plain("telegram.menu.btnBack"), "mn:home")}}
	}
	return a, nil
}
