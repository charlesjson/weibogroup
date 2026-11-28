package main

import (
	"context"
	_ "embed"
	"encoding/json"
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

type scope struct {
	bot            bot
	chat           tgChat
	actor          tgUser
	chatID, userID string
	rank           int
}

func (s scope) text(key string, values ...any) string {
	index := 0
	lang := s.actor.Language
	if lang == "" {
		lang = s.bot.Locale
	}
	if strings.HasPrefix(strings.ToLower(lang), "en") {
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

func (s scope) bind(ctx context.Context, tx *gorm.DB, arg string) (answer, error) {
	code := normalizeCode.ReplaceAllString(strings.ToUpper(arg), "")
	if code == "" {
		if s.bot.platform() == "discord" {
			return say(s.text("discord.bind.usage")), nil
		}
		return say(s.text("telegram.bind.usage")), nil
	}
	if _, err := s.target(ctx, tx); err != nil {
		return answer{}, err
	}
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
	if s.bot.platform() == "discord" {
		return say(s.text("telegram.bind.successPrivate", "level", level)), nil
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
	var result answer
	err := w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		_, active, err := findEnabledBot(ctx, tx, s.bot.platform(), s.bot.ID, s.bot.Owner, s.bot.Token)
		if err != nil || !active {
			return err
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
			return err
		}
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
				var keys []string
				if s.bot.platform() == "discord" {
					keys = strings.Fields("managed bind status")
					if s.rank >= 1 {
						keys = append(keys, strings.Fields("rules stats recent")...)
					}
					if s.rank >= 2 {
						keys = append(keys, strings.Fields("addRule setRule toggleRule")...)
					}
					if s.rank == 3 {
						keys = append(keys, strings.Fields("deleteRule grant revoke")...)
					}
				} else {
					keys = strings.Fields("managed start bind status")
					if s.rank >= 1 {
						keys = append(keys, strings.Fields("rules stats recent groups useGroup ask daily prompts")...)
					}
					if s.rank >= 2 {
						keys = append(keys, strings.Fields("addRule watchUser setRule toggleRule usePrompt")...)
					}
					if s.rank == 3 {
						keys = append(keys, strings.Fields("deleteRule grant revoke")...)
					}
				}
				for i := range keys {
					keys[i] = s.text("command.help." + keys[i])
				}
				result = say(strings.Join(keys, "\n"))
			case "grant", "revoke":
				result, err = s.accessCommand(ctx, tx, cmd, arg)
			case "groups", "usegroup", "prompts", "useprompt", "ask", "daily":
				if s.bot.platform() == "discord" {
					result = say(s.text("command.unknown"))
				} else {
					result, err = w.aiCommand(ctx, tx, s, cmd, arg, messageID)
				}
			default:
				result, err = w.ruleCommand(ctx, tx, s, cmd, arg, action)
			}
		}
		if err != nil {
			return err
		}
		if cmd != "bind" && cmd != "start" || s.bot.platform() == "discord" {
			event := "cmd./" + cmd
			if cmd == "card" {
				event = "cmd.callback.rule"
				if action == "mute" || action == "unmute" {
					event = "cmd.callback." + action
				}
			}
			if err = s.audit(ctx, tx, "command", event, params{}); err != nil {
				return err
			}
		}
		return nil
	})
	return result, err
}

var mention = regexp.MustCompile(`^<@!?(\d+)>$`)

func (s scope) accessCommand(ctx context.Context, tx *gorm.DB, cmd, arg string) (answer, error) {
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
	return say(s.text("command.revoke."+key, "userId", user)), nil
}
