package main

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"

	"weibogroup/internal/models"
)

type discordClient struct {
	bot
	http     *http.Client
	proxyURL *url.URL
	base     string
}

type discordChannel struct {
	ID         string `json:"id"`
	Type       int    `json:"type"`
	Name       string `json:"name"`
	Recipients []struct {
		Username string `json:"username"`
	} `json:"recipients"`
}

func (ch discordChannel) displayName() string {
	if strings.TrimSpace(ch.Name) != "" {
		return ch.Name
	}
	if len(ch.Recipients) > 0 && strings.TrimSpace(ch.Recipients[0].Username) != "" {
		return ch.Recipients[0].Username
	}
	return ""
}

func discordAPIBase(raw string) string {
	base := strings.TrimRight(strings.TrimSpace(raw), "/")
	if base == "" {
		return "https://discord.com/api/v10"
	}
	if strings.HasSuffix(base, "/api") {
		return base + "/v10"
	}
	return base
}

func newDiscordClient(b bot) *discordClient {
	tr, proxyURL := buildProxyTransport(b.ProxyType, b.Host, b.Port, b.User, b.Password)
	return &discordClient{
		bot:      b,
		http:     &http.Client{Transport: tr, Timeout: 35 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }},
		proxyURL: proxyURL,
		base:     discordAPIBase(b.Root),
	}
}

func (c *discordClient) do(ctx context.Context, method, path string, payload any, out any) error {
	reqCtx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	var bodyReader io.Reader
	if payload != nil {
		raw, err := json.Marshal(payload)
		if err != nil {
			return err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(reqCtx, method, c.base+path, bodyReader)
	if err != nil {
		return errors.New("invalid Discord API endpoint")
	}
	if c.Token != "" {
		req.Header.Set("Authorization", "Bot "+c.Token)
	}
	req.Header.Set("User-Agent", "DiscordBot (https://github.com/weibogroup, 1.0)")
	if payload != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := c.http.Do(req)
	if err != nil {
		return errors.New("Discord request failed or timed out")
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4<<20))
	if err != nil {
		return &apiError{resp.StatusCode, fmt.Sprintf("Discord HTTP %d: read failed", resp.StatusCode), 0}
	}
	if resp.StatusCode/100 != 2 {
		var errBody struct {
			Code       int     `json:"code"`
			Message    string  `json:"message"`
			RetryAfter float64 `json:"retry_after"`
		}
		_ = json.Unmarshal(data, &errBody)
		retrySec := int(math.Ceil(errBody.RetryAfter))
		if retrySec == 0 {
			if ra := strings.TrimSpace(resp.Header.Get("Retry-After")); ra != "" {
				if parsed, parseErr := strconv.ParseFloat(ra, 64); parseErr == nil && parsed > 0 {
					retrySec = int(math.Ceil(parsed))
				}
			}
		}
		msg := errBody.Message
		if msg == "" {
			msg = fmt.Sprintf("Discord HTTP %d", resp.StatusCode)
		}
		msg = redactSecrets(msg, c.Token, c.Password)
		return &apiError{resp.StatusCode, msg, retrySec}
	}
	if out != nil && len(bytes.TrimSpace(data)) > 0 {
		return json.Unmarshal(data, out)
	}
	return nil
}

func (c *discordClient) sendMessage(ctx context.Context, channelID, text string) error {
	return c.do(ctx, "POST", "/channels/"+url.PathEscape(channelID)+"/messages", params{
		"content":          truncate(text, 2000),
		"allowed_mentions": params{"parse": []string{}},
	}, nil)
}

func (c *discordClient) getChannel(ctx context.Context, channelID string) (discordChannel, error) {
	var ch discordChannel
	err := c.do(ctx, "GET", "/channels/"+url.PathEscape(channelID), nil, &ch)
	return ch, err
}

func (c *discordClient) getGatewayBot(ctx context.Context) (string, error) {
	var res struct {
		URL string `json:"url"`
	}
	if err := c.do(ctx, "GET", "/gateway/bot", nil, &res); err != nil {
		return "", err
	}
	if strings.TrimSpace(res.URL) == "" {
		return "", errors.New("Discord gateway URL is empty")
	}
	return res.URL, nil
}

func (c *discordClient) registerCommands(ctx context.Context, appID, locale string) error {
	if strings.TrimSpace(appID) == "" {
		return nil
	}
	return c.do(ctx, "PUT", "/applications/"+url.PathEscape(appID)+"/commands", discordSlashCommands(locale), nil)
}

func (c *discordClient) replyInteraction(ctx context.Context, interactionID, token, content string, ephemeral bool) error {
	data := params{
		"content":          truncate(content, 2000),
		"allowed_mentions": params{"parse": []string{}},
	}
	if ephemeral {
		data["flags"] = 64
	}
	return c.do(ctx, "POST", "/interactions/"+url.PathEscape(interactionID)+"/"+url.PathEscape(token)+"/callback", params{
		"type": 4,
		"data": data,
	}, nil)
}

func normalizeDiscordLocale(raw, fallback string) string {
	for _, candidate := range []string{raw, fallback} {
		low := strings.ToLower(strings.TrimSpace(candidate))
		if strings.HasPrefix(low, "zh") {
			return "zh-CN"
		}
		if strings.HasPrefix(low, "en") {
			return "en"
		}
	}
	return "zh-CN"
}

func discordSlashCommands(locale string) []params {
	localized := func(key string) params {
		return params{
			"description": localizeText(locale, key),
			"description_localizations": params{
				"en-US": localizeText("en", key),
				"zh-CN": localizeText("zh-CN", key),
			},
		}
	}
	opt := func(name, key string, required bool) params {
		p := localized(key)
		p["type"] = 3
		p["name"] = name
		p["required"] = required
		return p
	}
	cmd := func(name, key string, opts ...params) params {
		p := localized(key)
		p["name"] = name
		if len(opts) > 0 {
			p["options"] = opts
		}
		return p
	}
	return []params{
		cmd("bind", "bot.command.bind", opt("code", "discord.option.authCode", true)),
		cmd("status", "bot.command.status"),
		cmd("rules", "bot.command.rules"),
		cmd("addrule", "bot.command.addRule", opt("keywords", "discord.option.keywords", true)),
		cmd("setrule", "bot.command.setRule",
			opt("id", "discord.option.ruleId", true),
			opt("field", "discord.option.field", true),
			opt("value", "discord.option.value", true),
		),
		cmd("mute", "bot.command.mute", opt("id", "discord.option.ruleId", true)),
		cmd("unmute", "bot.command.unmute", opt("id", "discord.option.ruleId", true)),
		cmd("delrule", "bot.command.deleteRule", opt("id", "discord.option.ruleId", true)),
		cmd("stats", "bot.command.stats", opt("range", "discord.option.range", false)),
		cmd("recent", "bot.command.recent", opt("count", "discord.option.count", false)),
		cmd("grant", "bot.command.grant",
			opt("user", "discord.option.userId", true),
			opt("level", "discord.option.level", true),
		),
		cmd("revoke", "bot.command.revoke", opt("user", "discord.option.userId", true)),
		cmd("help", "bot.command.help"),
	}
}

func (w *worker) deliverDiscord(ctx context.Context, q queue, j job, b bot, claimStart time.Time, fenceDur time.Duration) error {
	dc := w.discordClient(b)
	var sendErr error
	var renderDur, apiDur, totalDeliverDur time.Duration
	if b.Token == "" {
		sendErr = &apiError{404, "discord config not found or disabled", 0}
		totalDeliverDur = time.Since(claimStart)
	} else {
		renderStart := time.Now()
		text, err := renderDiscordAlert(j.raw, j.template, b.Locale, w.zone)
		renderDur = time.Since(renderStart)
		if err != nil {
			sendErr = &apiError{400, err.Error(), 0}
			totalDeliverDur = time.Since(claimStart)
		} else {
			apiStart := time.Now()
			sendErr = dc.sendMessage(ctx, j.chat, text)
			apiEnd := time.Now()
			apiDur = apiEnd.Sub(apiStart)
			totalDeliverDur = apiEnd.Sub(claimStart)
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	finishStart := time.Now()
	applied, err := w.finish(ctx, q, j, sendErr)
	finishDur := time.Since(finishStart)
	logPushDeliveryTiming("discord", q, j, claimStart, fenceDur, renderDur, apiDur, finishDur, totalDeliverDur, sendErr)
	if err == nil && applied && sendErr == nil {
		w.maybeRefreshDiscordTarget(ctx, dc, j)
	}
	return err
}

func (w *worker) updateDiscordTargetMetadata(ctx context.Context, channelID int, owner, chatID string, ch discordChannel) error {
	return w.db.WithContext(ctx).Model(&models.PushTarget{}).
		Where("platform = ? AND channel_config_id = ? AND chat_id = ? AND owner_user_id = ?", "discord", channelID, chatID, owner).
		Updates(map[string]any{
			"chat_type":    gorm.Expr("coalesce(nullif(?, ''), chat_type)", strconv.Itoa(ch.Type)),
			"display_name": gorm.Expr("coalesce(nullif(?, ''), display_name)", ch.displayName()),
			"updated_at":   models.NowEpochExpr(),
		}).Error
}

func (w *worker) maybeRefreshDiscordTarget(ctx context.Context, dc *discordClient, j job) {
	now := time.Now()
	if !w.shouldRefreshTarget("discord", j.channel, j.chat, now) {
		return
	}
	var existing models.PushTarget
	err := w.db.WithContext(ctx).Model(&models.PushTarget{}).
		Select("chat_type, display_name, updated_at").
		Where("platform = ? AND channel_config_id = ? AND chat_id = ? AND owner_user_id = ?", "discord", j.channel, j.chat, j.owner).
		Take(&existing).Error
	if err == nil && existing.DisplayName != "" && existing.ChatType != "" && now.Unix()-existing.UpdatedAt < 86400 {
		w.markTargetRefreshed("discord", j.channel, j.chat, time.Unix(existing.UpdatedAt, 0))
		return
	}
	ch, chErr := dc.getChannel(ctx, j.chat)
	if chErr != nil {
		w.markTargetRefreshed("discord", j.channel, j.chat, now.Add(-(targetRefreshTTL - targetRefreshRetryTTL)))
		return
	}
	if dbErr := w.updateDiscordTargetMetadata(ctx, j.channel, j.owner, j.chat, ch); dbErr != nil {
		slog.Warn("Discord target metadata update failed", "configId", j.channel)
		w.markTargetRefreshed("discord", j.channel, j.chat, now.Add(-(targetRefreshTTL - targetRefreshRetryTTL)))
		return
	}
	w.markTargetRefreshed("discord", j.channel, j.chat, now)
}

func (w *worker) backfillDiscordTargets(ctx context.Context, dc *discordClient) {
	var chatIDs []string
	if err := w.db.WithContext(ctx).Model(&models.PushTarget{}).
		Where("platform = ? AND channel_config_id = ? AND owner_user_id = ? AND (display_name = '' OR chat_type = '')", "discord", dc.ID, dc.Owner).
		Pluck("chat_id", &chatIDs).Error; err != nil {
		return
	}
	for _, cid := range chatIDs {
		if cid == "" {
			continue
		}
		if ctx.Err() != nil {
			return
		}
		ch, err := dc.getChannel(ctx, cid)
		if err != nil {
			continue
		}
		_ = w.updateDiscordTargetMetadata(ctx, dc.ID, dc.Owner, cid, ch)
	}
}

type discordInteraction struct {
	ID        string `json:"id"`
	Type      int    `json:"type"`
	Token     string `json:"token"`
	GuildID   string `json:"guild_id"`
	ChannelID string `json:"channel_id"`
	Locale    string `json:"locale"`
	Channel   *struct {
		Name string `json:"name"`
		Type int    `json:"type"`
	} `json:"channel"`
	Member *struct {
		Permissions string `json:"permissions"`
		User        *struct {
			ID       string `json:"id"`
			Username string `json:"username"`
		} `json:"user"`
	} `json:"member"`
	User *struct {
		ID       string `json:"id"`
		Username string `json:"username"`
	} `json:"user"`
	Data *struct {
		Name    string `json:"name"`
		Options []struct {
			Name  string `json:"name"`
			Value any    `json:"value"`
		} `json:"options"`
	} `json:"data"`
}

func (in *discordInteraction) option(name string) string {
	if in.Data == nil {
		return ""
	}
	for _, o := range in.Data.Options {
		if o.Name == name && o.Value != nil {
			return strings.TrimSpace(fmt.Sprint(o.Value))
		}
	}
	return ""
}

func (in *discordInteraction) hasGuildBindPermission() bool {
	if in.GuildID == "" {
		return true
	}
	if in.Member == nil || in.Member.Permissions == "" {
		return false
	}
	bits, err := strconv.ParseUint(in.Member.Permissions, 10, 64)
	if err != nil {
		return false
	}
	const permAdmin uint64 = 1 << 3
	const permManageGuild uint64 = 1 << 5
	return (bits&permAdmin) != 0 || (bits&permManageGuild) != 0
}

func (w *worker) handleDiscordInteraction(ctx context.Context, dc *discordClient, raw json.RawMessage) {
	var in discordInteraction
	if err := json.Unmarshal(raw, &in); err != nil {
		return
	}
	// Type 2 = APPLICATION_COMMAND (Chat Input Slash Command)
	if in.Type != 2 || in.Data == nil || in.ID == "" || in.Token == "" {
		return
	}
	user := in.User
	if user == nil && in.Member != nil {
		user = in.Member.User
	}
	userID, username := "", ""
	if user != nil {
		userID = user.ID
		username = user.Username
	}
	chatType := "dm"
	if in.GuildID != "" {
		chatType = "guild_text"
	}
	title := username
	if in.Channel != nil && strings.TrimSpace(in.Channel.Name) != "" {
		title = in.Channel.Name
	}
	locale := normalizeDiscordLocale(in.Locale, dc.Locale)
	s := scope{
		bot: dc.bot,
		chat: tgChat{
			Type:  chatType,
			Title: title,
		},
		actor: tgUser{
			Username: username,
			Language: locale,
		},
		chatID: in.ChannelID,
		userID: userID,
	}
	name := strings.ToLower(strings.TrimSpace(in.Data.Name))
	ephemeral := name != "bind"

	// Guild bind requires Administrator or ManageGuild permission before touching DB.
	if name == "bind" && !in.hasGuildBindPermission() {
		_ = dc.replyInteraction(ctx, in.ID, in.Token, s.text("discord.bind.permission"), true)
		return
	}

	var arg string
	known := true
	switch name {
	case "bind":
		arg = in.option("code")
	case "status", "rules", "help":
		arg = ""
	case "addrule":
		arg = in.option("keywords")
	case "setrule":
		arg = strings.TrimSpace(in.option("id") + " " + in.option("field") + " " + in.option("value"))
	case "mute", "unmute", "delrule":
		arg = in.option("id")
	case "stats":
		arg = in.option("range")
	case "recent":
		arg = in.option("count")
	case "grant":
		arg = strings.TrimSpace(in.option("user") + " " + in.option("level"))
	case "revoke":
		arg = in.option("user")
	default:
		known = false
	}

	replyText := ""
	if !known {
		replyText = s.text("command.unknown")
	} else if w.db != nil {
		res, err := w.dispatch(ctx, s, name, arg, "", 0)
		if err != nil {
			slog.Warn("Discord command dispatch failed", "configId", dc.ID, "command", name, "error", err)
			replyText = s.text("command.callback.failed")
		} else {
			replyText = res.text
		}
	}
	if replyText == "" {
		return
	}
	if err := dc.replyInteraction(ctx, in.ID, in.Token, replyText, ephemeral); err != nil {
		slog.Warn("Discord interaction reply failed", "configId", dc.ID, "command", name, "error", err)
	}
}
