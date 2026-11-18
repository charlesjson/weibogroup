package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"
)

type chatRule struct {
	id, dest, destCount, enabled, hits int
	name, mode, template               string
	lists                              map[string][]string
}

func (s scope) rules(ctx context.Context, tx *sql.Tx) ([]chatRule, error) {
	rows, err := tx.QueryContext(ctx, `SELECT r.id,d.id,(SELECT count(*) FROM monitor_rule_destinations x WHERE x.rule_id=r.id),r.enabled,(SELECT count(*) FROM rule_hits h WHERE h.rule_id=r.id),r.name,r.match_type,d.template,r.keywords,r.source_accounts,r.source_groups,r.source_sender_uids,r.source_sender_names
 FROM monitor_rules r JOIN monitor_rule_destinations d ON d.rule_id=r.id JOIN push_targets t ON t.id=d.target_id WHERE r.owner_user_id=$1 AND d.platform='telegram' AND t.channel_config_id=$2 AND t.chat_id=$3 ORDER BY r.created_at DESC,r.id DESC`, s.bot.Owner, s.bot.ID, s.chatID)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var rules []chatRule
	for rows.Next() {
		var r chatRule
		var v [5][]byte
		if err = rows.Scan(&r.id, &r.dest, &r.destCount, &r.enabled, &r.hits, &r.name, &r.mode, &r.template, &v[0], &v[1], &v[2], &v[3], &v[4]); err != nil {
			return nil, err
		}
		r.lists = map[string][]string{}
		for i, k := range []string{"keywords", "accounts", "groups", "senders", "sendernames"} {
			var values []string
			if err = json.Unmarshal(v[i], &values); err != nil {
				return nil, err
			}
			r.lists[k] = values
		}
		rules = append(rules, r)
	}
	return rules, rows.Err()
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

func (s scope) addRule(ctx context.Context, tx *sql.Tx, cmd, arg string) (answer, error) {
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
	var key int
	err = tx.QueryRowContext(ctx, `INSERT INTO monitor_rules(owner_user_id,platform,name,keywords,source_sender_uids,created_by,created_at,updated_at)
 VALUES($1,'telegram',$2,$3,$4,$5,`+epoch+","+epoch+`) RETURNING id`, s.bot.Owner, name, jsonArray(keywords), jsonArray(senders), "tg:"+s.userID).Scan(&key)
	if err != nil {
		return answer{}, err
	}
	_, err = tx.ExecContext(ctx, `INSERT INTO monitor_rule_destinations(owner_user_id,platform,rule_id,target_id,created_at,updated_at) VALUES($1,'telegram',$2,$3,`+epoch+","+epoch+")", s.bot.Owner, key, target)
	if uid != "" {
		return say(s.text("command.watchUser.success", "id", key, "uid", uid, "keywords", suffix)), err
	}
	return say(s.text("command.addRule.success", "id", key, "keywords", name)), err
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

func (w *worker) ruleCommand(ctx context.Context, tx *sql.Tx, s scope, cmd, arg, action string) (answer, error) {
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
		_, err = tx.ExecContext(ctx, "UPDATE monitor_rules SET enabled=$1,updated_at="+epoch+" WHERE id=$2 AND owner_user_id=$3", r.enabled, key, s.bot.Owner)
		if cmd == "card" {
			a := s.card(*r)
			a.callback = s.text("command.callback." + k)
			return a, err
		}
		return say(s.text("command.toggle."+k, "id", key)), err
	}
	if cmd == "delrule" {
		_, err = tx.ExecContext(ctx, "DELETE FROM monitor_rules WHERE id=$1 AND owner_user_id=$2", key, s.bot.Owner)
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
			var ok bool
			if err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM accounts WHERE account_id=$1 AND owner_user_id=$2)", a, s.bot.Owner).Scan(&ok); err != nil {
				return answer{}, err
			}
			if !ok {
				return say(s.text("command.requireOwner")), nil
			}
		}
	}
	if field == "template" {
		old = r.template
		_, err = tx.ExecContext(ctx, "UPDATE monitor_rule_destinations SET template=$1,updated_at="+epoch+" WHERE id=$2 AND owner_user_id=$3", value, r.dest, s.bot.Owner)
	} else {
		_, err = tx.ExecContext(ctx, "UPDATE monitor_rules SET "+col+"=$1,updated_at="+epoch+" WHERE id=$2 AND owner_user_id=$3", bound, key, s.bot.Owner)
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
func (w *worker) stats(ctx context.Context, tx *sql.Tx, s scope, cmd, arg string, rules []chatRule) (answer, error) {
	now := time.Now().In(w.zone)
	var enabled, hits int
	for _, r := range rules {
		enabled += r.enabled
		hits += r.hits
	}
	if cmd == "status" {
		var count int
		err := tx.QueryRowContext(ctx, "SELECT count(*) FROM push_jobs WHERE owner_user_id=$1 AND platform='telegram' AND channel_config_id=$2 AND target_chat=$3 AND created_at>=$4", s.bot.Owner, s.bot.ID, s.chatID, time.Date(now.Year(), now.Month(), now.Day(), 0, 0, 0, 0, w.zone).Unix()).Scan(&count)
		return say(strings.Join([]string{s.text("command.status.title"), s.text("command.status.rules", "enabled", enabled, "total", len(rules)), s.text("command.status.pushes", "count", count)}, "\n")), err
	}
	limit := 500
	if cmd == "recent" {
		limit = 50
	}
	rows, err := tx.QueryContext(ctx, "SELECT id,status,created_at FROM (SELECT * FROM push_jobs WHERE owner_user_id=$1 AND platform='telegram' AND channel_config_id=$2 ORDER BY created_at DESC,id DESC LIMIT $3) q WHERE target_chat=$4 ORDER BY created_at DESC,id DESC", s.bot.Owner, s.bot.ID, limit, s.chatID)
	if err != nil {
		return answer{}, err
	}
	defer rows.Close()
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
	for rows.Next() {
		var key, at int64
		var status string
		if err = rows.Scan(&key, &status, &at); err != nil {
			return answer{}, err
		}
		if cmd == "recent" {
			label := s.text("command.recent." + status)
			if label == "" {
				label = status
			}
			lines = append(lines, fmt.Sprintf("#%d %s %s", key, label, time.Unix(at, 0).In(w.zone).Format("2006-01-02 15:04:05")))
			if len(lines) == n {
				break
			}
		} else if at >= now.Unix()-int64(days*86400) {
			total++
			if status == "sent" {
				sent++
			}
			if status == "dead" || status == "failed" {
				failed++
			}
		}
	}
	if err = rows.Err(); err != nil {
		return answer{}, err
	}
	if cmd == "recent" {
		if len(lines) == 0 {
			return say(s.text("command.recent.empty")), nil
		}
		return say(s.text("command.recent.title") + "\n" + strings.Join(lines, "\n")), nil
	}
	return say(strings.Join([]string{s.text("command.stats.title", "days", days), s.text("command.stats.rules", "count", len(rules)), s.text("command.stats.hits", "count", hits), s.text("command.stats.pushes", "total", total, "sent", sent, "failed", failed)}, "\n")), nil
}
