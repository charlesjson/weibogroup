package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	tgbot "github.com/go-telegram/bot"
	tgmodels "github.com/go-telegram/bot/models"
)

type tgUser struct {
	ID       int64
	Username string
	First    string `json:"first_name"`
	Last     string `json:"last_name"`
	Language string `json:"language_code"`
}

func (u tgUser) displayLabel() string {
	if u.Username != "" {
		return "@" + strings.TrimPrefix(u.Username, "@")
	}
	if n := strings.TrimSpace(u.First + " " + u.Last); n != "" {
		return n
	}
	return id(u.ID)
}

type tgChat struct {
	ID                    int64
	Type, Username, Title string
	First                 string `json:"first_name"`
	Last                  string `json:"last_name"`
}
type message struct {
	ID      int64 `json:"message_id"`
	Chat    tgChat
	From    tgUser
	Text    string
	ReplyTo *message `json:"reply_to_message"`
}
type update struct {
	ID       int64 `json:"update_id"`
	Message  *message
	Post     *message `json:"channel_post"`
	Callback *struct {
		ID, Data string
		From     tgUser
		Message  *message
	} `json:"callback_query"`
}

func (u update) chatKey() int64 {
	if u.Callback != nil && u.Callback.Message != nil {
		return u.Callback.Message.Chat.ID
	}
	if u.Post != nil {
		return u.Post.Chat.ID
	}
	if u.Message != nil {
		return u.Message.Chat.ID
	}
	return 0
}

type registration struct {
	Locale     string `json:"locale"`
	Registered bool   `json:"registered"`
	RetryAt    int64  `json:"retryAt"`
	Failures   int    `json:"-"`
}
type poller struct {
	client      *client
	cancel      context.CancelFunc
	done        chan struct{}
	mu          sync.Mutex
	state       string
	failures    int
	retryAt     int64
	lastError   string
	botUsername string
	botID       int64
	commands    []registration
}

func pause(ctx context.Context, d time.Duration) bool {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-t.C:
		return true
	}
}
func (w *worker) pollers(ctx context.Context) {
	running := map[int]*poller{}
	defer func() {
		for _, p := range running {
			p.cancel()
		}
		for _, p := range running {
			<-p.done
		}
	}()
	for ctx.Err() == nil {
		bots, err := listEnabledBots(ctx, w.db, "telegram")
		desired := map[int]bot{}
		tokens := map[string]bool{}
		if err == nil {
			for _, b := range bots {
				if !tokens[b.Token] {
					desired[b.ID] = b
					tokens[b.Token] = true
				}
			}
			w.pruneTelegramClients(desired)
			var stopping []*poller
			for id, p := range running {
				if desired[id] != p.client.bot {
					p.cancel()
					stopping = append(stopping, p)
					delete(running, id)
				}
			}
			for _, p := range stopping {
				<-p.done
			}
			for id, b := range desired {
				if running[id] == nil {
					pctx, cancel := context.WithCancel(ctx)
					p := &poller{client: w.telegramPollClient(b), cancel: cancel, done: make(chan struct{}), state: "starting", commands: []registration{{Locale: "default"}, {Locale: "en"}, {Locale: "zh"}}}
					running[id] = p
					go w.poll(pctx, p)
				}
			}
			for id := range desired {
				w.heartbeat(ctx, running[id])
			}
		} else if ctx.Err() == nil {
			slog.Warn("Telegram poller configuration unavailable", "error", err)
		}
		pause(ctx, 10*time.Second)
	}
}

func (p *poller) heartbeatCounters() params {
	p.mu.Lock()
	defer p.mu.Unlock()
	var last any
	if p.lastError != "" {
		last = p.lastError
	}
	var botUser any
	if p.botUsername != "" {
		botUser = p.botUsername
	}
	cmds := append([]registration(nil), p.commands...)
	return params{
		"state":               p.state,
		"consecutiveFailures": p.failures,
		"nextRetryAt":         p.retryAt,
		"lastError":           last,
		"botUsername":         botUser,
		"botId":               p.botID,
		"commands":            cmds,
	}
}

func (w *worker) heartbeat(ctx context.Context, p *poller) {
	counters := p.heartbeatCounters()
	state, _ := counters["state"].(string)
	w.writeHeartbeat(ctx, fmt.Sprintf("telegram-bot:%d", p.client.ID), p.client.Owner, state, counters)
}

func redactSecrets(msg string, secrets ...string) string {
	for _, secret := range secrets {
		if secret != "" {
			msg = strings.ReplaceAll(msg, secret, "[redacted]")
		}
	}
	return msg
}

func fromTelegramUser(u *tgmodels.User) tgUser {
	if u == nil {
		return tgUser{}
	}
	return tgUser{
		ID:       u.ID,
		Username: u.Username,
		First:    u.FirstName,
		Last:     u.LastName,
		Language: u.LanguageCode,
	}
}

func fromTelegramChat(c tgmodels.Chat) tgChat {
	return tgChat{
		ID:       c.ID,
		Type:     string(c.Type),
		Username: c.Username,
		Title:    c.Title,
		First:    c.FirstName,
		Last:     c.LastName,
	}
}

func fromTelegramMessage(m *tgmodels.Message) *message {
	if m == nil {
		return nil
	}
	out := &message{
		ID:   int64(m.ID),
		Chat: fromTelegramChat(m.Chat),
		From: fromTelegramUser(m.From),
		Text: m.Text,
	}
	if m.ReplyToMessage != nil {
		out.ReplyTo = &message{
			ID:   int64(m.ReplyToMessage.ID),
			Chat: fromTelegramChat(m.ReplyToMessage.Chat),
			From: fromTelegramUser(m.ReplyToMessage.From),
			Text: m.ReplyToMessage.Text,
		}
	}
	return out
}

func fromTelegramUpdate(upd *tgmodels.Update) update {
	if upd == nil {
		return update{}
	}
	out := update{
		ID:      upd.ID,
		Message: fromTelegramMessage(upd.Message),
		Post:    fromTelegramMessage(upd.ChannelPost),
	}
	if cb := upd.CallbackQuery; cb != nil {
		var msg *message
		if cb.Message.Message != nil {
			msg = fromTelegramMessage(cb.Message.Message)
		} else if cb.Message.InaccessibleMessage != nil {
			msg = &message{
				ID:   int64(cb.Message.InaccessibleMessage.MessageID),
				Chat: fromTelegramChat(cb.Message.InaccessibleMessage.Chat),
			}
		}
		out.Callback = &struct {
			ID, Data string
			From     tgUser
			Message  *message
		}{
			ID:      cb.ID,
			Data:    cb.Data,
			From:    fromTelegramUser(&cb.From),
			Message: msg,
		}
	}
	return out
}

func skippedUpdateDecodeID(err error) (int64, bool) {
	if err == nil {
		return 0, false
	}
	msg := err.Error()
	if !strings.Contains(msg, "error decode update") || !strings.Contains(msg, "skipped") {
		return 0, false
	}
	var updID int64
	_, _ = fmt.Sscanf(msg, "error decode update %d, skipped", &updID)
	return updID, true
}

func advanceMaxInt64(target *atomic.Int64, v int64) {
	for {
		cur := target.Load()
		if v <= cur || target.CompareAndSwap(cur, v) {
			return
		}
	}
}

func (w *worker) poll(ctx context.Context, p *poller) {
	defer close(p.done)
	defer p.client.http.CloseIdleConnections()
	var wg sync.WaitGroup
	for i := range p.commands {
		wg.Add(1)
		go func() { defer wg.Done(); p.register(ctx, i) }()
	}
	defer wg.Wait()

	sem := make(chan struct{}, 6)
	lastDone := map[int64]chan struct{}{}
	var cmdWg sync.WaitGroup
	defer cmdWg.Wait()

	var lastUpdateID atomic.Int64
	for ctx.Err() == nil {
		probe, cancel := context.WithTimeout(ctx, 15*time.Second)
		me, err := p.client.getMe(probe)
		cancel()
		var botUsername string
		if err == nil && me != nil {
			botUsername = me.Username
			p.mu.Lock()
			p.botUsername = strings.TrimPrefix(strings.TrimSpace(me.Username), "@")
			p.botID = me.ID
			p.mu.Unlock()
			err = p.client.deleteWebhook(ctx, false)
		}
		if err == nil {
			p.mu.Lock()
			p.state = "active"
			p.lastError = ""
			p.retryAt = 0
			p.mu.Unlock()
			w.heartbeat(ctx, p)

			pollCtx, cancelPoll := context.WithCancel(ctx)
			var pollErrMu sync.Mutex
			var pollErr error
			resetTimer := time.AfterFunc(30*time.Second, func() {
				if pollCtx.Err() == nil {
					p.mu.Lock()
					p.failures = 0
					p.mu.Unlock()
				}
			})
			pb, newErr := p.client.newPollBot(
				lastUpdateID.Load(),
				func(_ context.Context, _ *tgbot.Bot, upd *tgmodels.Update) {
					if upd == nil {
						return
					}
					advanceMaxInt64(&lastUpdateID, upd.ID)
					u := fromTelegramUpdate(upd)
					chatKey := u.chatKey()
					prev := lastDone[chatKey]
					done := make(chan struct{})
					lastDone[chatKey] = done
					if len(lastDone) > 256 {
						for k, ch := range lastDone {
							if k == chatKey {
								continue
							}
							select {
							case <-ch:
								delete(lastDone, k)
							default:
							}
						}
					}
					cmdWg.Add(1)
					go func(u update, prev, done chan struct{}, botUser string) {
						defer cmdWg.Done()
						defer close(done)
						if prev != nil {
							select {
							case <-prev:
							case <-ctx.Done():
								return
							}
						}
						select {
						case sem <- struct{}{}:
							defer func() { <-sem }()
						case <-ctx.Done():
							return
						}
						if cmdErr := w.command(ctx, p.client, botUser, u); cmdErr != nil && ctx.Err() == nil {
							slog.Warn("Telegram command failed", "bot", p.client.ID, "update", u.ID, "error", cmdErr)
						}
					}(u, prev, done, botUsername)
				},
				func(cbErr error) {
					if cbErr == nil || ctx.Err() != nil {
						return
					}
					if skippedID, ok := skippedUpdateDecodeID(cbErr); ok {
						if skippedID > 0 {
							advanceMaxInt64(&lastUpdateID, skippedID)
						}
						slog.Warn("Telegram update skipped due to decode error", "bot", p.client.ID, "update", skippedID, "error", truncate(redactSecrets(cbErr.Error(), p.client.Token, p.client.Password), 240))
						return
					}
					pollErrMu.Lock()
					if pollErr == nil {
						pollErr = cbErr
					}
					pollErrMu.Unlock()
					cancelPoll()
				},
			)
			if newErr != nil {
				resetTimer.Stop()
				cancelPoll()
				err = newErr
			} else {
				pb.Start(pollCtx)
				resetTimer.Stop()
				cancelPoll()
				pollErrMu.Lock()
				err = pollErr
				pollErrMu.Unlock()
			}
		}
		if ctx.Err() != nil {
			return
		}
		errText := "Telegram poll failed"
		if err != nil {
			errText = truncate(redactSecrets(err.Error(), p.client.Token, p.client.Password), 240)
		}
		p.mu.Lock()
		p.failures++
		delay := min(5<<min(p.failures-1, 6), 300)
		p.state = "degraded"
		p.retryAt = time.Now().Add(time.Duration(delay) * time.Second).UnixMilli()
		p.lastError = errText
		p.mu.Unlock()
		slog.Warn("Telegram poll failed", "bot", p.client.ID, "retrySec", delay, "error", errText)
		w.heartbeat(ctx, p)
		pause(ctx, time.Duration(delay)*time.Second)
	}
}
func (p *poller) register(ctx context.Context, index int) {
	reg := p.commands[index]
	locale := reg.Locale
	if locale == "default" {
		locale = p.client.Locale
	}
	commands := make([]tgmodels.BotCommand, 0, len(menu))
	for _, entry := range menu {
		description := localizeText(locale, entry.Key)
		commands = append(commands, tgmodels.BotCommand{Command: entry.Command, Description: description})
	}
	langCode := ""
	if reg.Locale != "default" {
		langCode = reg.Locale
	}
	for ctx.Err() == nil {
		call, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := p.client.setMyCommands(call, commands, langCode)
		cancel()
		if err == nil {
			reg.Registered = true
			reg.RetryAt = 0
		} else {
			reg.Failures++
			delay := min(5<<min(reg.Failures-1, 6), 300)
			var e *apiError
			if errors.As(err, &e) && e.RetryAfter > 0 {
				delay = e.RetryAfter
			}
			reg.RetryAt = time.Now().Add(time.Duration(delay) * time.Second).UnixMilli()
		}
		p.mu.Lock()
		p.commands[index] = reg
		p.mu.Unlock()
		if reg.Registered {
			return
		}
		pause(ctx, time.Until(time.UnixMilli(reg.RetryAt)))
	}
}
