package main

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
)

//go:embed messages.json
var translations []byte
var texts map[string][2]string

func init() {
	if err := json.Unmarshal(translations, &texts); err != nil {
		panic(err)
	}
}

type scope struct {
	bot            bot
	chat           tgChat
	actor          tgUser
	chatID, userID string
	rank           int
}

func (s scope) text(key string, values ...any) string {
	index := 0
	if strings.HasPrefix(strings.ToLower(s.actor.Language), "en") {
		index = 1
	}
	result := texts[key][index]
	for i := 0; i+1 < len(values); i += 2 {
		result = strings.ReplaceAll(result, "{"+fmt.Sprint(values[i])+"}", fmt.Sprint(values[i+1]))
	}
	return result
}
func (s scope) kind() string {
	switch s.chat.Type {
	case "private":
		return "user"
	case "supergroup":
		return "group"
	}
	return s.chat.Type
}
func (s scope) name() string {
	if s.chat.Title != "" {
		return s.chat.Title
	}
	if n := strings.TrimSpace(s.chat.First + " " + s.chat.Last); n != "" {
		return n
	}
	return atName(s.chat.Username)
}
func atName(s string) string {
	if s == "" {
		return ""
	}
	return "@" + s
}
func id(n int64) string {
	if n == 0 {
		return ""
	}
	return strconv.FormatInt(n, 10)
}
func (s scope) target(ctx context.Context, tx *sql.Tx) (int, error) {
	var key int
	err := tx.QueryRowContext(ctx, `INSERT INTO push_targets(owner_user_id,platform,channel_config_id,chat_id,chat_type,display_name,username,source,enabled,created_at,updated_at)
 VALUES($1,'telegram',$2,$3,$4,$5,$6,'bot',1,`+epoch+","+epoch+`) ON CONFLICT (platform,channel_config_id,chat_id) DO UPDATE SET
 chat_type=coalesce(nullif(excluded.chat_type,''),push_targets.chat_type),display_name=coalesce(nullif(excluded.display_name,''),push_targets.display_name),username=coalesce(nullif(excluded.username,''),push_targets.username),source='bot',enabled=1,updated_at=excluded.updated_at WHERE push_targets.owner_user_id=excluded.owner_user_id RETURNING id`, s.bot.Owner, s.bot.ID, s.chatID, s.kind(), s.name(), atName(s.chat.Username)).Scan(&key)
	return key, err
}
func (s scope) grant(ctx context.Context, tx *sql.Tx, user, name, level string, code any) (int, error) {
	var grant int
	err := tx.QueryRowContext(ctx, `INSERT INTO whitelist_grants(owner_user_id,platform,channel_config_id,chat_id,chat_type,display_name,user_id,user_name,level,source,auth_code_id,enabled,verified_at,created_at,updated_at)
 VALUES($1,'telegram',$2,$3,$4,$5,$6,$7,$8,'bot',$9,1,`+epoch+","+epoch+","+epoch+`) ON CONFLICT(platform,channel_config_id,chat_id,user_id)
 DO UPDATE SET chat_type=excluded.chat_type,display_name=excluded.display_name,user_name=excluded.user_name,level=excluded.level,source='bot',enabled=1,auth_code_id=excluded.auth_code_id,verified_at=excluded.verified_at,updated_at=excluded.updated_at WHERE whitelist_grants.owner_user_id=excluded.owner_user_id RETURNING id`, s.bot.Owner, s.bot.ID, s.chatID, s.kind(), s.name(), user, name, level, code).Scan(&grant)
	return grant, err
}
func (s scope) audit(ctx context.Context, tx *sql.Tx, kind, action string, details params) error {
	data, _ := json.Marshal(details)
	_, err := tx.ExecContext(ctx, `INSERT INTO activity_logs(owner_user_id,kind,platform,channel_config_id,chat_id,user_id,action,detail_json,created_at) VALUES($1,$2,'telegram',$3,$4,$5,$6,$7,`+epoch+")", s.bot.Owner, kind, s.bot.ID, s.chatID, s.userID, action, string(data))
	return err
}

var normalizeCode = regexp.MustCompile(`[^A-Z2-9]`)
var privateCode = regexp.MustCompile(`^[A-Za-z2-9 -]{8,20}$`)
var commandLine = regexp.MustCompile(`^/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$`)
var cardAction = regexp.MustCompile(`^sr:(\d+)(?::(\w+))?$`)

type answer struct {
	text     string
	buttons  [][]params
	callback string
}

func say(s string) answer { return answer{text: s} }
func (s scope) bind(ctx context.Context, tx *sql.Tx, arg string) (answer, error) {
	code := normalizeCode.ReplaceAllString(strings.ToUpper(arg), "")
	if code == "" {
		return say(s.text("telegram.bind.usage")), nil
	}
	if _, err := s.target(ctx, tx); err != nil {
		return answer{}, err
	}
	var key int
	var level string
	err := tx.QueryRowContext(ctx, `UPDATE auth_codes SET used_count=used_count+1 WHERE owner_user_id=$1 AND code=$2 AND used_count<max_uses AND expires_at>`+epoch+` RETURNING id,level`, s.bot.Owner, code).Scan(&key, &level)
	if errors.Is(err, sql.ErrNoRows) {
		return say(s.text("telegram.bind.invalid")), nil
	}
	if err != nil {
		return answer{}, err
	}
	user := s.userID
	if s.kind() == "channel" {
		user = ""
	}
	if _, err = s.grant(ctx, tx, user, s.actor.Username, level, key); err != nil {
		return answer{}, err
	}
	if s.kind() == "group" && user != "" {
		if _, err = s.grant(ctx, tx, "", "", "viewer", key); err != nil {
			return answer{}, err
		}
	}
	if s.kind() == "user" && level == "owner" {
		if _, err = tx.ExecContext(ctx, "UPDATE telegram_bots SET default_target=$1,updated_at="+epoch+" WHERE id=$2 AND owner_user_id=$3 AND default_target=''", s.chatID, s.bot.ID, s.bot.Owner); err != nil {
			return answer{}, err
		}
	}
	if err = s.audit(ctx, tx, "auth", "auth.redeem.ok", params{"authCodeId": key, "level": level}); err != nil {
		return answer{}, err
	}
	actor := atName(s.actor.Username)
	if actor == "" {
		actor = s.userID
	}
	k := "successGroup"
	if s.kind() == "user" {
		k = "successPrivate"
	} else if s.kind() == "channel" {
		k = "successChannel"
	}
	return say(s.text("telegram.bind."+k, "level", level, "actor", actor)), nil
}
func (s *scope) permission(ctx context.Context, tx *sql.Tx, write bool) error {
	err := tx.QueryRowContext(ctx, `SELECT coalesce(max(CASE WHEN user_id='' THEN CASE WHEN $5 THEN 0 ELSE 1 END WHEN level='owner' THEN 3 WHEN level='admin' THEN 2 ELSE 1 END),0) FROM whitelist_grants WHERE owner_user_id=$1 AND channel_config_id=$2 AND platform='telegram' AND chat_id=$3 AND user_id IN ('',$4) AND enabled=1`, s.bot.Owner, s.bot.ID, s.chatID, s.userID, write).Scan(&s.rank)
	if err != nil {
		return err
	}
	if s.rank == 0 {
		for _, v := range strings.FieldsFunc(os.Getenv("TELEGRAM_ADMIN_OVERRIDE"), func(r rune) bool { return r == ',' || r == ' ' || r == '\n' || r == '\t' }) {
			if v == s.chatID || v == s.userID || s.actor.Username != "" && strings.EqualFold(strings.TrimPrefix(v, "@"), s.actor.Username) {
				s.rank = 3
				break
			}
		}
	}
	return nil
}
func (w *worker) command(ctx context.Context, c *client, username string, u update) error {
	m := u.Message
	if u.Post != nil {
		m = u.Post
	}
	cmd, arg, action := "", "", ""
	var actor tgUser
	if cb := u.Callback; cb != nil {
		m = cb.Message
		parts := cardAction.FindStringSubmatch(cb.Data)
		if parts == nil {
			return nil
		}
		cmd, arg, action = "card", parts[1], parts[2]
		actor = cb.From
	} else if m != nil {
		actor = m.From
		parts := commandLine.FindStringSubmatch(strings.TrimSpace(m.Text))
		if parts != nil {
			if u.Post == nil && (len(m.Entities) == 0 || m.Entities[0].Type != "bot_command" || m.Entities[0].Offset != 0 || !strings.HasPrefix(m.Text, "/")) {
				return nil
			}
			if parts[2] != "" && !strings.EqualFold(username, parts[2]) {
				return nil
			}
			cmd, arg = strings.ToLower(parts[1]), strings.TrimSpace(parts[3])
		} else if m.Chat.Type == "private" && privateCode.MatchString(strings.TrimSpace(m.Text)) {
			cmd, arg = "bind", m.Text
		}
	}
	if m == nil || cmd == "" || u.Post != nil && cmd != "bind" {
		return nil
	}
	if cmd != "card" {
		known := false
		for _, entry := range menu {
			if cmd == entry.Command {
				known = true
				break
			}
		}
		if !known {
			return nil
		}
	}
	s := scope{bot: c.bot, actor: actor, chat: m.Chat, userID: id(actor.ID), chatID: id(m.Chat.ID)}
	if cmd == "bind" && s.kind() != "user" && normalizeCode.ReplaceAllString(strings.ToUpper(arg), "") != "" {
		_ = c.call(ctx, "deleteMessage", params{"chat_id": s.chatID, "message_id": m.ID}, nil)
	}
	reply, err := w.dispatch(ctx, s, cmd, arg, action, m.ID)
	if err != nil {
		if u.Callback != nil {
			_ = c.call(ctx, "answerCallbackQuery", params{"callback_query_id": u.Callback.ID, "text": s.text("command.callback.failed")}, nil)
		}
		return err
	}
	if reply.text == "" {
		return nil
	}
	args := params{"chat_id": s.chatID, "text": reply.text}
	if len(reply.buttons) > 0 {
		args["reply_markup"] = params{"inline_keyboard": reply.buttons}
	}
	if u.Callback != nil {
		if err = c.call(ctx, "answerCallbackQuery", params{"callback_query_id": u.Callback.ID, "text": reply.callback}, nil); err != nil {
			return err
		}
		args["message_id"] = m.ID
		return c.call(ctx, "editMessageText", args, nil)
	}
	return c.call(ctx, "sendMessage", args, nil)
}
func (w *worker) dispatch(ctx context.Context, s scope, cmd, arg, action string, messageID int64) (answer, error) {
	tx, err := w.db.BeginTx(ctx, nil)
	if err != nil {
		return answer{}, err
	}
	defer tx.Rollback()
	var active bool
	err = tx.QueryRowContext(ctx, "SELECT EXISTS("+botSelect+" AND b.id=$1 AND b.owner_user_id=$2 AND b.bot_token=$3)", s.bot.ID, s.bot.Owner, s.bot.Token).Scan(&active)
	if err != nil || !active {
		return answer{}, err
	}
	level := 1
	switch cmd {
	case "help", "status", "start", "bind":
		level = 0
	case "addrule", "watchuser", "setrule", "mute", "unmute", "useprompt":
		level = 2
	case "grant", "revoke", "delrule":
		level = 3
	case "card":
		if action == "mute" || action == "unmute" {
			level = 2
		}
	}
	if err = s.permission(ctx, tx, level >= 2); err != nil {
		return answer{}, err
	}
	var result answer
	if s.rank < level {
		result = say(s.text([]string{"", "command.requireRead", "command.requireWrite", "command.requireOwner"}[level]))
	} else {
		switch cmd {
		case "start":
			_, err = s.target(ctx, tx)
			result = say(s.text("telegram.bind.startPrompt"))
		case "bind":
			result, err = s.bind(ctx, tx, arg)
		case "help":
			keys := strings.Fields("managed start bind status")
			if s.rank >= 1 {
				keys = append(keys, strings.Fields("rules stats recent groups useGroup ask daily prompts")...)
			}
			if s.rank >= 2 {
				keys = append(keys, strings.Fields("addRule watchUser setRule toggleRule usePrompt")...)
			}
			if s.rank == 3 {
				keys = append(keys, strings.Fields("deleteRule grant revoke")...)
			}
			for i := range keys {
				keys[i] = s.text("command.help." + keys[i])
			}
			result = say(strings.Join(keys, "\n"))
		case "grant", "revoke":
			result, err = s.accessCommand(ctx, tx, cmd, arg)
		case "groups", "usegroup", "prompts", "useprompt", "ask", "daily":
			result, err = w.aiCommand(ctx, tx, s, cmd, arg, messageID)
		default:
			result, err = w.ruleCommand(ctx, tx, s, cmd, arg, action)
		}
	}
	if err != nil {
		return answer{}, err
	}
	if cmd != "bind" && cmd != "start" {
		event := "cmd./" + cmd
		if cmd == "card" {
			event = "cmd.callback.rule"
			if action == "mute" || action == "unmute" {
				event = "cmd.callback." + action
			}
		}
		if err = s.audit(ctx, tx, "command", event, params{}); err != nil {
			return answer{}, err
		}
	}
	return result, tx.Commit()
}

var mention = regexp.MustCompile(`^<@!?(\d+)>$`)

func (s scope) accessCommand(ctx context.Context, tx *sql.Tx, cmd, arg string) (answer, error) {
	parts := strings.Fields(arg)
	if cmd == "grant" {
		if len(parts) != 2 {
			return say(s.text("command.grant.usage")), nil
		}
		user, level := mention.ReplaceAllString(parts[0], "$1"), strings.ToLower(parts[1])
		if level != "owner" && level != "admin" && level != "viewer" {
			return say(s.text("command.grant.usage")), nil
		}
		key, err := s.grant(ctx, tx, user, user, level, nil)
		return say(s.text("command.grant.success", "userId", user, "level", s.text("command.level."+level), "id", key)), err
	}
	if arg == "" {
		return say(s.text("command.revoke.usage")), nil
	}
	user := mention.ReplaceAllString(arg, "$1")
	res, err := tx.ExecContext(ctx, "UPDATE whitelist_grants SET enabled=0,updated_at="+epoch+" WHERE platform='telegram' AND owner_user_id=$1 AND channel_config_id=$2 AND chat_id=$3 AND user_id=$4", s.bot.Owner, s.bot.ID, s.chatID, user)
	if err != nil {
		return answer{}, err
	}
	n, _ := res.RowsAffected()
	key := "success"
	if n == 0 {
		key = "notFound"
	}
	return say(s.text("command.revoke."+key, "userId", user)), nil
}
