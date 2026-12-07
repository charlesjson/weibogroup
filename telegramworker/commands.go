package main

import (
	"context"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"regexp"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
)

//go:embed messages.json
var translations []byte
var texts map[string][2]string

func init() {
	if err := json.Unmarshal(translations, &texts); err != nil {
		panic(err)
	}
}

type rawHTML string

var simpleHTMLTag = regexp.MustCompile(`</?(?:b|i|code|pre|a(?:\s+[^>]*)?)>`)

type scope struct {
	bot            bot
	chat           tgChat
	actor          tgUser
	replyActor     *tgUser
	chatID, userID string
	rank           int
	isCallback     bool
	notifyTyping   func()
}

func (s scope) isEnglish() bool {
	lang := s.actor.Language
	if lang == "" {
		lang = s.bot.Locale
	}
	return isEnglishLocale(lang)
}

func (s scope) isHTML() bool {
	return s.bot.platform() == "telegram"
}

func (s scope) esc(v string) string {
	if s.isHTML() {
		return htmlEscaper.Replace(v)
	}
	return v
}

func (s scope) bold(v string) string {
	if s.isHTML() {
		return "<b>" + htmlEscaper.Replace(v) + "</b>"
	}
	return v
}

func (s scope) code(v string) string {
	if s.isHTML() {
		return "<code>" + htmlEscaper.Replace(v) + "</code>"
	}
	return "`" + v + "`"
}

func (s scope) roleKey() string {
	switch s.rank {
	case 3:
		return "owner"
	case 2:
		return "admin"
	case 1:
		return "viewer"
	default:
		return "unbound"
	}
}

func (s scope) roleLabel() string {
	return s.plain("command.level." + s.roleKey())
}

func (s scope) plain(key string, values ...any) string {
	index := 0
	if s.isEnglish() {
		index = 1
	}
	result := texts[key][index]
	for i := 0; i+1 < len(values); i += 2 {
		val := fmt.Sprint(values[i+1])
		if raw, ok := values[i+1].(rawHTML); ok {
			val = simpleHTMLTag.ReplaceAllString(string(raw), "")
		}
		result = strings.ReplaceAll(result, "{"+fmt.Sprint(values[i])+"}", val)
	}
	return result
}

func (s scope) text(key string, values ...any) string {
	if !s.isHTML() {
		return s.plain(key, values...)
	}
	index := 0
	if s.isEnglish() {
		index = 1
	}
	result := htmlEscaper.Replace(texts[key][index])
	for i := 0; i+1 < len(values); i += 2 {
		var val string
		if raw, ok := values[i+1].(rawHTML); ok {
			val = string(raw)
		} else {
			val = htmlEscaper.Replace(fmt.Sprint(values[i+1]))
		}
		result = strings.ReplaceAll(result, "{"+fmt.Sprint(values[i])+"}", val)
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
	return "@" + strings.TrimPrefix(s, "@")
}
func id(n int64) string {
	if n == 0 {
		return ""
	}
	return strconv.FormatInt(n, 10)
}

func (s scope) target(ctx context.Context, tx *gorm.DB) (int, error) {
	now := time.Now().Unix()
	row := models.PushTarget{
		OwnerUserID:     s.bot.Owner,
		Platform:        s.bot.platform(),
		ChannelConfigID: s.bot.ID,
		ChatID:          s.chatID,
		ChatType:        s.kind(),
		DisplayName:     s.name(),
		Username:        atName(s.chat.Username),
		Source:          "bot",
		Enabled:         1,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	err := tx.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "platform"}, {Name: "channel_config_id"}, {Name: "chat_id"}},
		Where: clause.Where{Exprs: []clause.Expression{
			gorm.Expr("push_targets.owner_user_id = excluded.owner_user_id"),
		}},
		DoUpdates: clause.Assignments(map[string]any{
			"chat_type":    gorm.Expr("coalesce(nullif(excluded.chat_type,''), push_targets.chat_type)"),
			"display_name": gorm.Expr("coalesce(nullif(excluded.display_name,''), push_targets.display_name)"),
			"username":     gorm.Expr("coalesce(nullif(excluded.username,''), push_targets.username)"),
			"source":       "bot",
			"enabled":      1,
			"updated_at":   models.NowEpochExpr(),
		}),
	}, clause.Returning{Columns: []clause.Column{{Name: "id"}}}).Create(&row).Error
	return row.ID, err
}

func (s scope) grant(ctx context.Context, tx *gorm.DB, user, name, level string, codeID *int) (int, error) {
	now := time.Now().Unix()
	row := models.WhitelistGrant{
		OwnerUserID:     s.bot.Owner,
		Platform:        s.bot.platform(),
		ChannelConfigID: s.bot.ID,
		ChatID:          s.chatID,
		ChatType:        s.kind(),
		DisplayName:     s.name(),
		UserID:          user,
		UserName:        name,
		Level:           level,
		Source:          "bot",
		AuthCodeID:      codeID,
		Enabled:         1,
		VerifiedAt:      now,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	err := tx.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "platform"}, {Name: "channel_config_id"}, {Name: "chat_id"}, {Name: "user_id"}},
		Where: clause.Where{Exprs: []clause.Expression{
			gorm.Expr("whitelist_grants.owner_user_id = excluded.owner_user_id"),
		}},
		DoUpdates: clause.Assignments(map[string]any{
			"chat_type":    gorm.Expr("excluded.chat_type"),
			"display_name": gorm.Expr("excluded.display_name"),
			"user_name":    gorm.Expr("excluded.user_name"),
			"level":        gorm.Expr("excluded.level"),
			"source":       "bot",
			"enabled":      1,
			"auth_code_id": gorm.Expr("excluded.auth_code_id"),
			"verified_at":  models.NowEpochExpr(),
			"updated_at":   models.NowEpochExpr(),
		}),
	}, clause.Returning{Columns: []clause.Column{{Name: "id"}}}).Create(&row).Error
	return row.ID, err
}

func (s scope) audit(ctx context.Context, tx *gorm.DB, kind, action string, details params) error {
	data, _ := json.Marshal(details)
	return tx.WithContext(ctx).Create(&models.ActivityLog{
		OwnerUserID:     s.bot.Owner,
		Kind:            kind,
		Platform:        s.bot.platform(),
		ChannelConfigID: s.bot.ID,
		ChatID:          s.chatID,
		UserID:          s.userID,
		Action:          action,
		DetailJSON:      string(data),
		CreatedAt:       time.Now().Unix(),
	}).Error
}

var (
	normalizeCode    = regexp.MustCompile(`[^A-Z2-9]`)
	privateCode      = regexp.MustCompile(`^[A-Za-z2-9 -]{8,20}$`)
	commandLine      = regexp.MustCompile(`^/(\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$`)
	cardAction       = regexp.MustCompile(`^sr:(\d+)(?::([a-z]+(?::[a-z]+)?))?$`)
	rulesPageAction  = regexp.MustCompile(`^rl:(\d+)$`)
	menuAction       = regexp.MustCompile(`^mn:(home|rules|groups|prompts|stats|recent|status|help)$`)
	alertAction      = regexp.MustCompile(`^al:(\d+):(card|mute)$`)
	groupPickAction  = regexp.MustCompile(`^ug:(\d+)$`)
	groupPageAction  = regexp.MustCompile(`^ugp:(\d+)$`)
	promptPickAction = regexp.MustCompile(`^up:(\d+|off)$`)
	promptPageAction = regexp.MustCompile(`^upp:(\d+)$`)
)

type answer struct {
	text        string
	buttons     [][]params
	callback    string
	showAlert   bool
	keepMessage bool
	sendNew     bool
}

func say(s string) answer { return answer{text: s} }

func toastAlert(msg string) answer {
	return answer{callback: msg, showAlert: true, keepMessage: true}
}

func parseCallback(data string) (cmd, arg, action string, ok bool) {
	if m := cardAction.FindStringSubmatch(data); m != nil {
		return "card", m[1], m[2], true
	}
	if m := rulesPageAction.FindStringSubmatch(data); m != nil {
		return "rules", m[1], "", true
	}
	if m := menuAction.FindStringSubmatch(data); m != nil {
		if m[1] == "home" {
			return "menu", "", "", true
		}
		if m[1] == "rules" || m[1] == "groups" || m[1] == "prompts" {
			return m[1], "1", "", true
		}
		return m[1], "", "", true
	}
	if m := alertAction.FindStringSubmatch(data); m != nil {
		if m[2] == "card" {
			return "alertcard", m[1], "card", true
		}
		return "alertmute", m[1], "mute", true
	}
	if m := groupPickAction.FindStringSubmatch(data); m != nil {
		return "usegroup", m[1], "cb", true
	}
	if m := groupPageAction.FindStringSubmatch(data); m != nil {
		return "groups", m[1], "", true
	}
	if m := promptPickAction.FindStringSubmatch(data); m != nil {
		return "useprompt", m[1], "cb", true
	}
	if m := promptPageAction.FindStringSubmatch(data); m != nil {
		return "prompts", m[1], "", true
	}
	return "", "", "", false
}

func parseSlashCommand(text, botUsername string) (cmd, arg string, matched bool) {
	trimmed := strings.TrimSpace(text)
	parts := commandLine.FindStringSubmatch(trimmed)
	if parts == nil {
		return "", "", false
	}
	if parts[2] != "" && botUsername != "" && !strings.EqualFold(botUsername, parts[2]) {
		return "", "", false
	}
	return strings.ToLower(parts[1]), strings.TrimSpace(parts[3]), true
}

func isKnownCommand(cmd string) bool {
	for _, entry := range menu {
		if cmd == entry.Command {
			return true
		}
	}
	return false
}

func (s scope) bind(ctx context.Context, tx *gorm.DB, arg string) (answer, error) {
	code := normalizeCode.ReplaceAllString(strings.ToUpper(arg), "")
	if code == "" {
		if s.bot.platform() == "discord" {
			return say(s.text("discord.bind.usage")), nil
		}
		return say(s.text("telegram.bind.usage")), nil
	}
	// Redeem auth code BEFORE creating push_targets so invalid/expired codes never pollute push_targets.
	var redeemed models.AuthCode
	res := tx.WithContext(ctx).Model(&redeemed).
		Clauses(clause.Returning{Columns: []clause.Column{{Name: "id"}, {Name: "level"}}}).
		Where("owner_user_id = ? AND code = ? AND used_count < max_uses AND expires_at > extract(epoch from now())::int", s.bot.Owner, code).
		UpdateColumn("used_count", gorm.Expr("used_count + 1"))
	if res.Error != nil {
		return answer{}, res.Error
	}
	if res.RowsAffected == 0 {
		return say(s.text("telegram.bind.invalid")), nil
	}
	if _, err := s.target(ctx, tx); err != nil {
		return answer{}, err
	}
	key := redeemed.ID
	level := redeemed.Level
	user := s.userID
	if s.kind() == "channel" {
		user = ""
	}
	if _, err := s.grant(ctx, tx, user, s.actor.Username, level, &key); err != nil {
		return answer{}, err
	}
	if (s.kind() == "group" || s.kind() == "guild_text") && user != "" {
		if _, err := s.grant(ctx, tx, "", "", "viewer", &key); err != nil {
			return answer{}, err
		}
	}
	if (s.kind() == "user" || s.kind() == "dm") && level == "owner" {
		var model any = &models.TelegramBot{}
		if s.bot.platform() == "discord" {
			model = &models.DiscordConfig{}
		}
		if err := tx.WithContext(ctx).Model(model).
			Where("id = ? AND owner_user_id = ? AND default_target = ''", s.bot.ID, s.bot.Owner).
			Updates(map[string]any{
				"default_target": s.chatID,
				"updated_at":     models.NowEpochExpr(),
			}).Error; err != nil {
			return answer{}, err
		}
	}
	if err := s.audit(ctx, tx, "auth", "auth.redeem.ok", params{"authCodeId": key, "level": level}); err != nil {
		return answer{}, err
	}
	levelLabel := s.plain("command.level." + level)
	if levelLabel == "" {
		levelLabel = level
	}
	if s.bot.platform() == "discord" {
		return say(s.text("telegram.bind.successPrivate", "level", levelLabel)), nil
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
	a := say(s.text("telegram.bind."+k, "level", levelLabel, "actor", actor))
	if s.kind() != "channel" {
		a.buttons = [][]params{{button(s.plain("telegram.menu.btnOpen"), "mn:home")}}
	}
	return a, nil
}

func (s *scope) permission(ctx context.Context, tx *gorm.DB, write bool) error {
	var rank int
	err := tx.WithContext(ctx).Model(&models.WhitelistGrant{}).
		Select("coalesce(max(CASE WHEN user_id = '' THEN CASE WHEN ? THEN 0 ELSE 1 END WHEN level = 'owner' THEN 3 WHEN level = 'admin' THEN 2 ELSE 1 END), 0)", write).
		Where("owner_user_id = ? AND channel_config_id = ? AND platform = ? AND chat_id = ? AND user_id IN (?, ?) AND enabled = 1",
			s.bot.Owner, s.bot.ID, s.bot.platform(), s.chatID, "", s.userID).
		Scan(&rank).Error
	if err != nil {
		return err
	}
	s.rank = rank
	if s.rank == 0 && s.bot.platform() == "telegram" {
		for _, v := range strings.FieldsFunc(os.Getenv("TELEGRAM_ADMIN_OVERRIDE"), func(r rune) bool { return r == ',' || r == ' ' || r == '\n' || r == '\t' }) {
			if v == s.chatID || v == s.userID || s.actor.Username != "" && strings.EqualFold(strings.TrimPrefix(v, "@"), s.actor.Username) {
				s.rank = 3
				break
			}
		}
	}
	return nil
}

func (w *worker) menuHub(ctx context.Context, tx *gorm.DB, s scope) (answer, error) {
	enabled, total, err := s.ruleCounts(ctx, tx)
	if err != nil {
		return answer{}, err
	}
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
	title := s.bold(s.plain("telegram.menu.title"))
	if s.bot.Label != "" {
		title += " · " + s.esc(s.bot.Label)
	}
	body := s.text("telegram.menu.welcome",
		"role", s.roleLabel(),
		"enabled", enabled,
		"total", total,
		"group", groupName,
		"prompt", promptName,
	)
	return answer{
		text: title + "\n" + body,
		buttons: [][]params{
			{
				button(s.plain("telegram.menu.btnRules"), "mn:rules"),
				button(s.plain("telegram.menu.btnGroups"), "mn:groups"),
				button(s.plain("telegram.menu.btnPrompts"), "mn:prompts"),
			},
			{
				button(s.plain("telegram.menu.btnStats"), "mn:stats"),
				button(s.plain("telegram.menu.btnRecent"), "mn:recent"),
			},
			{
				button(s.plain("telegram.menu.btnStatus"), "mn:status"),
				button(s.plain("telegram.menu.btnHelp"), "mn:help"),
			},
		},
	}, nil
}

func (w *worker) command(ctx context.Context, c *client, username string, u update) error {
	m := u.Message
	if u.Post != nil {
		m = u.Post
	}
	cmd, arg, action := "", "", ""
	var actor tgUser
	var replyActor *tgUser
	isCallback := false
	if cb := u.Callback; cb != nil {
		isCallback = true
		m = cb.Message
		actor = cb.From
		var ok bool
		cmd, arg, action, ok = parseCallback(cb.Data)
		if !ok || m == nil {
			_ = c.call(ctx, "answerCallbackQuery", params{"callback_query_id": cb.ID}, nil)
			return nil
		}
	} else if m != nil {
		actor = m.From
		if m.ReplyTo != nil && m.ReplyTo.From.ID != 0 {
			uCopy := m.ReplyTo.From
			replyActor = &uCopy
		}
		trimmed := strings.TrimSpace(m.Text)
		if parsedCmd, parsedArg, matched := parseSlashCommand(trimmed, username); matched {
			cmd, arg = parsedCmd, parsedArg
			w.clearPendingEdit(c.ID, id(m.Chat.ID), id(actor.ID))
			if !isKnownCommand(cmd) {
				if u.Post == nil && m.Chat.Type == "private" {
					s := scope{bot: c.bot, actor: actor, chat: m.Chat, userID: id(actor.ID), chatID: id(m.Chat.ID)}
					return c.sendHTML(ctx, s.chatID, s.text("telegram.command.unknown"), 0, [][]params{{button(s.plain("telegram.menu.btnOpen"), "mn:home")}})
				}
				return nil
			}
		} else if u.Post == nil && trimmed != "" {
			if _, ok := w.getPendingEdit(c.ID, id(m.Chat.ID), id(actor.ID)); ok {
				cmd, arg = "pendingedit", trimmed
			} else if m.Chat.Type == "private" && privateCode.MatchString(trimmed) {
				cmd, arg = "autobind", trimmed
			}
		}
	}
	if m == nil || cmd == "" || (u.Post != nil && cmd != "bind") {
		return nil
	}
	s := scope{
		bot:        c.bot,
		actor:      actor,
		replyActor: replyActor,
		chat:       m.Chat,
		userID:     id(actor.ID),
		chatID:     id(m.Chat.ID),
		isCallback: isCallback,
		notifyTyping: func() {
			_ = c.sendChatAction(ctx, id(m.Chat.ID), "typing")
		},
	}
	deleteFailed := false
	isBindWithCode := (cmd == "bind" || (cmd == "start" && arg != "")) && normalizeCode.ReplaceAllString(strings.ToUpper(arg), "") != ""
	if isBindWithCode && s.kind() != "user" {
		if delErr := c.call(ctx, "deleteMessage", params{"chat_id": s.chatID, "message_id": m.ID}, nil); delErr != nil {
			deleteFailed = true
		}
	}
	reply, err := w.dispatch(ctx, s, cmd, arg, action, m.ID)
	if err != nil {
		if u.Callback != nil {
			_ = c.call(ctx, "answerCallbackQuery", params{"callback_query_id": u.Callback.ID, "text": s.plain("command.callback.failed"), "show_alert": true}, nil)
		}
		return err
	}
	if deleteFailed && reply.text != "" {
		reply.text += "\n" + s.text("telegram.bind.deleteWarn")
	}
	if u.Callback != nil {
		cbArgs := params{"callback_query_id": u.Callback.ID}
		if reply.callback != "" {
			cbArgs["text"] = reply.callback
		}
		if reply.showAlert {
			cbArgs["show_alert"] = true
		}
		if err = c.call(ctx, "answerCallbackQuery", cbArgs, nil); err != nil {
			return err
		}
		if reply.keepMessage || reply.text == "" {
			return nil
		}
		if reply.sendNew {
			return c.sendHTML(ctx, s.chatID, reply.text, 0, reply.buttons)
		}
		args := params{
			"chat_id":              s.chatID,
			"message_id":           m.ID,
			"text":                 reply.text,
			"parse_mode":           "HTML",
			"link_preview_options": params{"is_disabled": true},
		}
		if len(reply.buttons) > 0 {
			args["reply_markup"] = params{"inline_keyboard": reply.buttons}
		}
		err = c.call(ctx, "editMessageText", args, nil)
		if isParseEntitiesError(err) {
			delete(args, "parse_mode")
			err = c.call(ctx, "editMessageText", args, nil)
		}
		if isMessageNotModifiedError(err) {
			return nil
		}
		return err
	}
	if reply.text == "" {
		return nil
	}
	return c.sendHTML(ctx, s.chatID, reply.text, 0, reply.buttons)
}

func requiredPermissionLevel(cmd, action string) int {
	switch cmd {
	case "help", "status", "start", "bind", "autobind":
		return 0
	case "addrule", "watchuser", "setrule", "mute", "unmute", "useprompt", "grants", "pendingedit", "alertmute":
		return 2
	case "grant", "revoke", "delrule":
		return 3
	case "card":
		switch action {
		case "", "cancel":
			return 1
		case "delask", "delok":
			return 3
		default:
			return 2
		}
	default:
		return 1
	}
}

func (w *worker) dispatch(ctx context.Context, s scope, cmd, arg, action string, messageID int64) (answer, error) {
	var result answer
	var submitPlan *aiSubmitPlan
	var dispatchScope scope
	err := w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		_, active, err := findEnabledBot(ctx, tx, s.bot.platform(), s.bot.ID, s.bot.Owner, s.bot.Token)
		if err != nil || !active {
			return err
		}
		level := requiredPermissionLevel(cmd, action)
		if err = s.permission(ctx, tx, level >= 2); err != nil {
			return err
		}
		if cmd == "autobind" {
			if s.rank > 0 {
				return nil
			}
			result, err = s.bind(ctx, tx, arg)
			return err
		}
		if s.rank < level {
			denyKey := []string{"", "command.requireRead", "command.requireWrite", "command.requireOwner"}[level]
			if s.isCallback {
				result = toastAlert(s.plain(denyKey))
			} else {
				result = say(s.text(denyKey))
			}
		} else {
			switch cmd {
			case "start":
				if arg != "" {
					result, err = s.bind(ctx, tx, arg)
				} else if s.rank >= 1 {
					result, err = w.menuHub(ctx, tx, s)
				} else {
					result = say(s.text("telegram.bind.startPrompt"))
				}
			case "menu":
				result, err = w.menuHub(ctx, tx, s)
			case "bind":
				result, err = s.bind(ctx, tx, arg)
			case "help":
				result = s.helpAnswer()
			case "grants", "grant", "revoke":
				result, err = s.accessCommand(ctx, tx, cmd, arg)
			case "groups", "usegroup", "prompts", "useprompt":
				if s.bot.platform() == "discord" {
					result = say(s.text("command.unknown"))
				} else {
					result, err = w.aiCommand(ctx, tx, s, cmd, arg, action, messageID)
				}
			case "ask", "daily":
				if s.bot.platform() == "discord" {
					result = say(s.text("command.unknown"))
				} else {
					submitPlan, result, err = w.prepareAISubmit(ctx, tx, s, cmd, arg)
					if err != nil {
						return err
					}
					if submitPlan != nil {
						dispatchScope = s
						return nil
					}
				}
			default:
				result, err = w.ruleCommand(ctx, tx, s, cmd, arg, action, messageID)
			}
		}
		if err != nil {
			return err
		}
		if cmd != "bind" && cmd != "start" && cmd != "autobind" || s.bot.platform() == "discord" {
			event := "cmd./" + cmd
			if cmd == "card" || cmd == "alertcard" || cmd == "alertmute" {
				event = "cmd.callback.rule"
				if action != "" {
					event = "cmd.callback." + strings.Split(action, ":")[0]
				}
			}
			if err = s.audit(ctx, tx, "command", event, params{}); err != nil {
				return err
			}
		}
		return nil
	})
	if err != nil || submitPlan == nil {
		return result, err
	}
	// Run outbound Telegram typing HTTP and up to 30s gRPC Submit outside any DB transaction.
	resp, immediate, ok := w.executeAISubmit(ctx, dispatchScope, submitPlan)
	err = w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if ok {
			var recErr error
			result, recErr = w.recordAISubmit(ctx, tx, dispatchScope, submitPlan, resp, messageID)
			if recErr != nil {
				return recErr
			}
		} else {
			result = immediate
		}
		return dispatchScope.audit(ctx, tx, "command", "cmd./"+cmd, params{})
	})
	return result, err
}

func (s scope) helpAnswer() answer {
	var keys []string
	if s.bot.platform() == "discord" {
		keys = strings.Fields("managed bind status")
		if s.rank >= 1 {
			keys = append(keys, strings.Fields("rules stats recent")...)
		}
		if s.rank >= 2 {
			keys = append(keys, strings.Fields("addRule setRule toggleRule grants")...)
		}
		if s.rank == 3 {
			keys = append(keys, strings.Fields("deleteRule grant revoke")...)
		}
	} else {
		keys = strings.Fields("managed start bind status")
		if s.rank >= 1 {
			keys = append(keys, strings.Fields("menu rules stats recent groups useGroup ask daily prompts")...)
		}
		if s.rank >= 2 {
			keys = append(keys, strings.Fields("addRule watchUser setRule toggleRule usePrompt grants")...)
		}
		if s.rank == 3 {
			keys = append(keys, strings.Fields("deleteRule grant revoke")...)
		}
	}
	lines := make([]string, len(keys))
	for i, k := range keys {
		if i == 0 {
			lines[i] = s.bold(s.plain("command.help." + k))
		} else {
			lines[i] = s.text("command.help." + k)
		}
	}
	a := say(strings.Join(lines, "\n"))
	if s.isHTML() && s.rank >= 1 {
		a.buttons = [][]params{{button(s.plain("telegram.menu.btnBack"), "mn:home")}}
	}
	return a
}

var mention = regexp.MustCompile(`^<@!?(\d+)>$`)

func (s scope) accessCommand(ctx context.Context, tx *gorm.DB, cmd, arg string) (answer, error) {
	if cmd == "grants" {
		var rows []models.WhitelistGrant
		if err := tx.WithContext(ctx).Model(&models.WhitelistGrant{}).
			Where("platform = ? AND owner_user_id = ? AND channel_config_id = ? AND chat_id = ? AND enabled = 1",
				s.bot.platform(), s.bot.Owner, s.bot.ID, s.chatID).
			Order("CASE WHEN level = 'owner' THEN 0 WHEN level = 'admin' THEN 1 ELSE 2 END, id ASC").
			Find(&rows).Error; err != nil {
			return answer{}, err
		}
		if len(rows) == 0 {
			return say(s.text("command.grants.empty")), nil
		}
		lines := []string{s.bold(s.plain("command.grants.title"))}
		for _, g := range rows {
			lvl := s.plain("command.level." + g.Level)
			if lvl == "" {
				lvl = g.Level
			}
			if g.UserID == "" {
				lines = append(lines, fmt.Sprintf("• %s — %s", s.esc(s.plain("command.grants.chatWide")), s.esc(lvl)))
			} else {
				namePart := ""
				if g.UserName != "" && g.UserName != g.UserID {
					namePart = " (" + s.esc(g.UserName) + ")"
				}
				lines = append(lines, fmt.Sprintf("• %s%s — %s", s.code(g.UserID), namePart, s.esc(lvl)))
			}
		}
		a := say(strings.Join(lines, "\n"))
		if s.isHTML() {
			a.buttons = [][]params{{button(s.plain("telegram.menu.btnBack"), "mn:home")}}
		}
		return a, nil
	}

	parts := strings.Fields(arg)
	if cmd == "grant" {
		var user, userName, level string
		if len(parts) == 1 && s.replyActor != nil && s.replyActor.ID != 0 {
			user = id(s.replyActor.ID)
			userName = s.replyActor.displayLabel()
			level = strings.ToLower(parts[0])
		} else if len(parts) == 2 {
			user = mention.ReplaceAllString(parts[0], "$1")
			userName = user
			level = strings.ToLower(parts[1])
		} else {
			return say(s.text("command.grant.usage")), nil
		}
		if level != "owner" && level != "admin" && level != "viewer" {
			return say(s.text("command.grant.usage")), nil
		}
		key, err := s.grant(ctx, tx, user, userName, level, nil)
		return say(s.text("command.grant.success", "userId", rawHTML(s.code(user)), "level", s.plain("command.level."+level), "id", key)), err
	}

	// revoke
	user := ""
	if arg == "" && s.replyActor != nil && s.replyActor.ID != 0 {
		user = id(s.replyActor.ID)
	} else if arg != "" {
		user = mention.ReplaceAllString(strings.TrimSpace(arg), "$1")
	}
	if user == "" {
		return say(s.text("command.revoke.usage")), nil
	}
	res := tx.WithContext(ctx).Model(&models.WhitelistGrant{}).
		Where("platform = ? AND owner_user_id = ? AND channel_config_id = ? AND chat_id = ? AND user_id = ?",
			s.bot.platform(), s.bot.Owner, s.bot.ID, s.chatID, user).
		Updates(map[string]any{
			"enabled":    0,
			"updated_at": models.NowEpochExpr(),
		})
	if res.Error != nil {
		return answer{}, res.Error
	}
	key := "success"
	if res.RowsAffected == 0 {
		key = "notFound"
	}
	return say(s.text("command.revoke."+key, "userId", rawHTML(s.code(user)))), nil
}

func (w *worker) currentAIScopeNames(ctx context.Context, tx *gorm.DB, s scope) (groupName, promptName string, err error) {
	if s.bot.platform() != "telegram" {
		return "", "", nil
	}
	var scopeRow models.TelegramAIScope
	err = tx.WithContext(ctx).Model(&models.TelegramAIScope{}).
		Where("owner_user_id = ? AND channel_config_id = ? AND telegram_chat_id = ?", s.bot.Owner, s.bot.ID, s.chatID).
		Take(&scopeRow).Error
	if err != nil {
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return "", "", nil
		}
		return "", "", err
	}
	if scopeRow.GroupID != "" {
		groupName = scopeRow.AccountID + "/" + scopeRow.GroupID
		var grp models.Group
		if gErr := tx.WithContext(ctx).Model(&models.Group{}).
			Select("name").
			Where("account_id = ? AND group_id = ?", scopeRow.AccountID, scopeRow.GroupID).
			Take(&grp).Error; gErr == nil && strings.TrimSpace(grp.Name) != "" {
			groupName = grp.Name
		}
	}
	if scopeRow.PromptProfileID != nil && *scopeRow.PromptProfileID != "" {
		var prof models.AIPromptProfile
		if pErr := tx.WithContext(ctx).Model(&models.AIPromptProfile{}).
			Select("name").
			Where("id = ? AND owner_user_id = ?", *scopeRow.PromptProfileID, s.bot.Owner).
			Take(&prof).Error; pErr == nil && strings.TrimSpace(prof.Name) != "" {
			promptName = prof.Name
		}
	}
	return groupName, promptName, nil
}
