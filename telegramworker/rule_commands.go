package main

import (
	"context"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"gorm.io/gorm"

	"weibogroup/internal/models"
)

type chatRule struct {
	id, dest, destCount, enabled, hits int
	name, mode, template               string
	lists                              map[string][]string
}

type chatRuleRow struct {
	ID          int    `gorm:"column:id"`
	DestID      int    `gorm:"column:dest_id"`
	DestCount   int    `gorm:"column:dest_count"`
	Enabled     int    `gorm:"column:enabled"`
	Hits        int    `gorm:"column:hits"`
	Name        string `gorm:"column:name"`
	MatchType   string `gorm:"column:match_type"`
	Template    string `gorm:"column:template"`
	Keywords    []byte `gorm:"column:keywords"`
	Accounts    []byte `gorm:"column:source_accounts"`
	Groups      []byte `gorm:"column:source_groups"`
	Senders     []byte `gorm:"column:source_sender_uids"`
	SenderNames []byte `gorm:"column:source_sender_names"`
}

func (s scope) rules(ctx context.Context, tx *gorm.DB) ([]chatRule, error) {
	var rows []chatRuleRow
	err := tx.WithContext(ctx).Table("monitor_rules AS r").
		Select("r.id, d.id AS dest_id, (SELECT count(*) FROM monitor_rule_destinations x WHERE x.rule_id = r.id) AS dest_count, r.enabled, (SELECT count(*) FROM rule_hits h WHERE h.rule_id = r.id) AS hits, r.name, r.match_type, d.template, r.keywords, r.source_accounts, r.source_groups, r.source_sender_uids, r.source_sender_names").
		Joins("JOIN monitor_rule_destinations AS d ON d.rule_id = r.id").
		Joins("JOIN push_targets AS t ON t.id = d.target_id").
		Where("r.owner_user_id = ? AND d.platform = ? AND t.channel_config_id = ? AND t.chat_id = ?",
			s.bot.Owner, s.bot.platform(), s.bot.ID, s.chatID).
		Order("r.created_at DESC, r.id DESC").
		Scan(&rows).Error
	if err != nil {
		return nil, err
	}
	rules := make([]chatRule, 0, len(rows))
	for _, row := range rows {
		r := chatRule{
			id:        row.ID,
			dest:      row.DestID,
			destCount: row.DestCount,
			enabled:   row.Enabled,
			hits:      row.Hits,
			name:      row.Name,
			mode:      row.MatchType,
			template:  row.Template,
			lists:     map[string][]string{},
		}
		blobs := [5][]byte{row.Keywords, row.Accounts, row.Groups, row.Senders, row.SenderNames}
		for i, k := range []string{"keywords", "accounts", "groups", "senders", "sendernames"} {
			var values []string
			if err = json.Unmarshal(blobs[i], &values); err != nil {
				return nil, err
			}
			r.lists[k] = values
		}
		rules = append(rules, r)
	}
	return rules, nil
}

func (s scope) join(v []string) string {
	if strings.HasPrefix(s.actor.Language, "en") {
		return strings.Join(v, ", ")
	}
	return strings.Join(v, "、")
}

func list(s string) []string {
	out := []string{}
	for _, x := range strings.FieldsFunc(s, func(r rune) bool { return r == ',' || r == '\n' }) {
		if x = strings.TrimSpace(x); x != "" {
			out = append(out, x)
		}
	}
	return out
}

func jsonArray(v []string) string { b, _ := json.Marshal(v); return string(b) }

var senderPattern = regexp.MustCompile(`^(\d+)(?:\s+([\s\S]+))?$`)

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
	keywords := list(arg)
	if len(keywords) == 0 && uid == "" {
		return say(s.text("command.addRule.usage")), nil
	}
	target, err := s.target(ctx, tx)
	if err != nil {
		return answer{}, err
	}
	name := s.join(keywords)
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
		SourceSenderUIDs: jsonArray(senders),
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
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	err = tx.WithContext(ctx).Create(&dest).Error
	if uid != "" {
		return say(s.text("command.watchUser.success", "id", rule.ID, "uid", uid, "keywords", suffix)), err
	}
	return say(s.text("command.addRule.success", "id", rule.ID, "keywords", name)), err
}

func button(text, data string) params { return params{"text": text, "callback_data": data} }

func (s scope) card(r chatRule) answer {
	status, action := "muted", "unmute"
	lbl := "actionUnmute"
	if r.enabled == 1 {
		status, action, lbl = "enabled", "mute", "actionMute"
	}
	prefix := fmt.Sprintf("sr:%d:", r.id)
	lines := []string{fmt.Sprintf("📮 #%d %s", r.id, s.text("command.rule."+status))}
	for _, x := range [][2]string{{"name", r.name}, {"keywords", s.join(r.lists["keywords"])}, {"match", s.text("command.match." + r.mode)}, {"accounts", s.join(r.lists["accounts"])}, {"groups", s.join(r.lists["groups"])}, {"senderUids", s.join(r.lists["senders"])}, {"senderNames", s.join(r.lists["sendernames"])}} {
		v := x[1]
		if v == "" {
			v = s.text("common.empty")
		}
		lines = append(lines, s.text("command.rule."+x[0], "value", truncate(v, 65)))
	}
	template := r.template
	if template == "" {
		template = s.text("common.empty")
	}
	lines = append(lines, s.text("command.rule.destinations", "count", r.destCount), s.text("command.rule.template", "value", truncate(template, 65)))
	return answer{text: strings.Join(lines, "\n"), buttons: [][]params{{button(s.text("command.rule."+lbl), prefix+action)}, {button(s.text("command.rule.editKeywords"), prefix+"keywords"), button(s.text("command.rule.editMatchType"), prefix+"matchtype"), button(s.text("command.rule.editName"), prefix+"name")}, {button(s.text("command.rule.editAccounts"), prefix+"accounts"), button(s.text("command.rule.editGroups"), prefix+"groups"), button(s.text("command.rule.editTemplate"), prefix+"template")}}}
}

var setfield = regexp.MustCompile(`^(\d+)\s+(\S+)\s+([\s\S]+)$`)

func (w *worker) ruleCommand(ctx context.Context, tx *gorm.DB, s scope, cmd, arg, action string) (answer, error) {
	if cmd == "addrule" || cmd == "watchuser" {
		return s.addRule(ctx, tx, cmd, arg)
	}
	rules, err := s.rules(ctx, tx)
	if err != nil {
		return answer{}, err
	}
	if cmd == "status" || cmd == "stats" || cmd == "recent" {
		return w.stats(ctx, tx, s, cmd, arg, rules)
	}
	if cmd == "rules" {
		if len(rules) == 0 {
			return say(s.text("command.rules.empty")), nil
		}
		a := say(s.text("command.rules.title"))
		for _, r := range rules {
			mark := "🔇"
			if r.enabled == 1 {
				mark = "✅"
			}
			name := r.name
			if name == "" {
				name = s.join(r.lists["keywords"])
			}
			a.text += fmt.Sprintf("\n#%d %s %s", r.id, mark, name)
			if r.name == "" {
				name = s.text("command.rules.unnamed")
			}
			a.buttons = append(a.buttons, []params{button(fmt.Sprintf("#%d %s %s", r.id, name, mark), fmt.Sprintf("sr:%d", r.id))})
		}
		return a, nil
	}
	field, value := "", ""
	if cmd == "setrule" {
		m := setfield.FindStringSubmatch(arg)
		if m == nil {
			return say(s.text("command.setRule.usage", "fields", "name / keywords / matchtype / accounts / groups / senders / sendernames / template")), nil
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
	var r *chatRule
	for i := range rules {
		if rules[i].id == key {
			r = &rules[i]
			break
		}
	}
	if r == nil {
		return say(s.text("command.rule.notFound", "id", key)), nil
	}
	if cmd == "card" && action != "mute" && action != "unmute" {
		return s.card(*r), nil
	}
	if r.destCount > 1 && s.rank < 3 && field != "template" {
		return say(s.text("command.sharedRule.ownerOnly")), nil
	}
	if cmd == "mute" || cmd == "unmute" || cmd == "card" {
		r.enabled = 1
		k := "unmuted"
		if cmd == "mute" || action == "mute" {
			r.enabled = 0
			k = "muted"
		}
		err = tx.WithContext(ctx).Model(&models.MonitorRule{}).
			Where("id = ? AND owner_user_id = ?", key, s.bot.Owner).
			Updates(map[string]any{"enabled": r.enabled, "updated_at": models.NowEpochExpr()}).Error
		if cmd == "card" {
			a := s.card(*r)
			a.callback = s.text("command.callback." + k)
			return a, err
		}
		return say(s.text("command.toggle."+k, "id", key)), err
	}
	if cmd == "delrule" {
		err = tx.WithContext(ctx).Where("id = ? AND owner_user_id = ?", key, s.bot.Owner).Delete(&models.MonitorRule{}).Error
		return say(s.text("command.delete.success", "id", key)), err
	}
	columns := map[string]string{"name": "name", "keywords": "keywords", "matchtype": "match_type", "accounts": "source_accounts", "groups": "source_groups", "senders": "source_sender_uids", "sendernames": "source_sender_names", "template": "template"}
	col := columns[field]
	if col == "" {
		return say(s.text("command.setRule.unknownField", "field", field, "usage", s.text("command.setRule.usage", "fields", "name / keywords / matchtype / accounts / groups / senders / sendernames / template"))), nil
	}
	old := r.name
	bound := value
	if _, ok := r.lists[field]; ok {
		old = s.join(r.lists[field])
		r.lists[field] = list(value)
		bound = jsonArray(r.lists[field])
	}
	if field == "matchtype" {
		if value != "contains" && value != "exact" && value != "regex" {
			return say(s.text("command.setRule.invalidMatchType")), nil
		}
		old = r.mode
		r.mode = value
	}
	if r.mode == "regex" {
		for _, k := range r.lists["keywords"] {
			if len(utf16.Encode([]rune(k))) > 200 {
				return say(s.text("command.setRule.regexTooLong", "max", 200)), nil
			}
		}
	}
	if len(r.lists["keywords"])+len(r.lists["senders"])+len(r.lists["sendernames"]) == 0 {
		return say(s.text("command.addRule.usage")), nil
	}
	if field == "accounts" {
		for _, a := range r.lists[field] {
			var count int64
			if err = tx.WithContext(ctx).Model(&models.Account{}).
				Where("account_id = ? AND owner_user_id = ?", a, s.bot.Owner).
				Count(&count).Error; err != nil {
				return answer{}, err
			}
			if count == 0 {
				return say(s.text("command.requireOwner")), nil
			}
		}
	}
	if field == "template" {
		old = r.template
		err = tx.WithContext(ctx).Model(&models.MonitorRuleDestination{}).
			Where("id = ? AND owner_user_id = ?", r.dest, s.bot.Owner).
			Updates(map[string]any{"template": value, "updated_at": models.NowEpochExpr()}).Error
	} else {
		err = tx.WithContext(ctx).Model(&models.MonitorRule{}).
			Where("id = ? AND owner_user_id = ?", key, s.bot.Owner).
			Updates(map[string]any{col: bound, "updated_at": models.NowEpochExpr()}).Error
	}
	label := map[string]string{"matchtype": "matchType", "sendernames": "senderNames"}[field]
	if label == "" {
		label = field
	}
	if old == "" {
		old = s.text("common.empty")
	}
	if value == "" {
		value = s.text("common.empty")
	}
	return say(strings.Join([]string{s.text("command.setRule.updated", "id", key, "field", s.text("command.field."+label)), s.text("command.setRule.oldValue", "value", old), s.text("command.setRule.newValue", "value", value)}, "\n")), err
}

func (w *worker) stats(ctx context.Context, tx *gorm.DB, s scope, cmd, arg string, rules []chatRule) (answer, error) {
	now := time.Now().In(w.zone)
	var enabled, hits int
	for _, r := range rules {
		enabled += r.enabled
		hits += r.hits
	}
	if cmd == "status" {
		var count int64
		startOfDay := time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, w.zone).Unix()
		err := tx.WithContext(ctx).Model(&models.PushJob{}).
			Where("owner_user_id = ? AND platform = ? AND channel_config_id = ? AND target_chat = ? AND created_at >= ?",
				s.bot.Owner, s.bot.platform(), s.bot.ID, s.chatID, startOfDay).
			Count(&count).Error
		return say(strings.Join([]string{s.text("command.status.title"), s.text("command.status.rules", "enabled", enabled, "total", len(rules)), s.text("command.status.pushes", "count", count)}, "\n")), err
	}
	limit := 500
	if cmd == "recent" {
		limit = 50
	}
	sub := tx.Model(&models.PushJob{}).
		Select("id, status, created_at, target_chat").
		Where("owner_user_id = ? AND platform = ? AND channel_config_id = ?", s.bot.Owner, s.bot.platform(), s.bot.ID).
		Order("created_at DESC, id DESC").
		Limit(limit)
	var jobs []struct {
		ID        int64  `gorm:"column:id"`
		Status    string `gorm:"column:status"`
		CreatedAt int64  `gorm:"column:created_at"`
	}
	if err := tx.WithContext(ctx).Table("(?) AS q", sub).
		Select("id, status, created_at").
		Where("target_chat = ?", s.chatID).
		Order("created_at DESC, id DESC").
		Scan(&jobs).Error; err != nil {
		return answer{}, err
	}
	days, _ := strconv.Atoi(number.FindString(arg))
	if arg == "" || number.FindString(arg) == "" {
		days = 7
	}
	days = min(30, max(1, days))
	n, _ := strconv.Atoi(arg)
	if arg == "" {
		n = 5
	}
	n = min(10, max(1, n))
	total, sent, failed := 0, 0, 0
	lines := []string{}
	for _, item := range jobs {
		if cmd == "recent" {
			label := s.text("command.recent." + item.Status)
			if label == "" {
				label = item.Status
			}
			lines = append(lines, fmt.Sprintf("#%d %s %s", item.ID, label, time.Unix(item.CreatedAt, 0).In(w.zone).Format("2006-01-02 15:04:05")))
			if len(lines) == n {
				break
			}
		} else if item.CreatedAt >= now.Unix()-int64(days*86400) {
			total++
			if item.Status == "sent" {
				sent++
			}
			if item.Status == "dead" || item.Status == "failed" {
				failed++
			}
		}
	}
	if cmd == "recent" {
		if len(lines) == 0 {
			return say(s.text("command.recent.empty")), nil
		}
		return say(s.text("command.recent.title") + "\n" + strings.Join(lines, "\n")), nil
	}
	return say(strings.Join([]string{s.text("command.stats.title", "days", days), s.text("command.stats.rules", "count", len(rules)), s.text("command.stats.hits", "count", hits), s.text("command.stats.pushes", "total", total, "sent", sent, "failed", failed)}, "\n")), nil
}
