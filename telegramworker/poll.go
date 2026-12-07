package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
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
			for id, p := range running {
				if desired[id] != p.client.bot {
					p.cancel()
					<-p.done
					delete(running, id)
				}
			}
			for id, b := range desired {
				if running[id] == nil {
					pctx, cancel := context.WithCancel(ctx)
					p := &poller{client: newClient(b), cancel: cancel, done: make(chan struct{}), state: "starting", commands: []registration{{Locale: "default"}, {Locale: "en"}, {Locale: "zh"}}}
					running[id] = p
					go w.poll(pctx, p)
				}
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
	if w.db == nil {
		return
	}
	counters := p.heartbeatCounters()
	state, _ := counters["state"].(string)
	data, _ := json.Marshal(counters)
	status, breaker := "unknown", "closed"
	if state == "active" {
		status = "active"
	} else if state == "degraded" {
		status, breaker = state, "open"
	}
	now := time.Now().Unix()
	var pollOK *int64
	if status == "active" {
		pollOK = &now
	}
	hb := models.WorkerHeartbeat{
		WorkerKey:     fmt.Sprintf("telegram-bot:%d", p.client.ID),
		Owner:         p.client.Owner,
		SessionStatus: status,
		BreakerState:  breaker,
		LastBeatAt:    now,
		LastPollOKAt:  pollOK,
		CountersJSON:  string(data),
		UpdatedAt:     now,
	}
	err := w.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "worker_key"}},
		DoUpdates: clause.Assignments(map[string]any{
			"owner":           hb.Owner,
			"session_status":  hb.SessionStatus,
			"breaker_state":   hb.BreakerState,
			"last_beat_at":    models.NowEpochExpr(),
			"last_poll_ok_at": gorm.Expr("coalesce(excluded.last_poll_ok_at, worker_heartbeats.last_poll_ok_at)"),
			"counters_json":   hb.CountersJSON,
			"updated_at":      models.NowEpochExpr(),
		}),
	}).Create(&hb).Error
	if err != nil && ctx.Err() == nil {
		slog.Warn("Telegram heartbeat write failed", "bot", p.client.ID, "error", err)
	}
}

func redactSecrets(msg string, secrets ...string) string {
	for _, secret := range secrets {
		if secret != "" {
			msg = strings.ReplaceAll(msg, secret, "[redacted]")
		}
	}
	return msg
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

	for ctx.Err() == nil {
		var me tgUser
		probe, cancel := context.WithTimeout(ctx, 15*time.Second)
		err := p.client.call(probe, "getMe", params{}, &me)
		cancel()
		if err == nil {
			p.mu.Lock()
			p.botUsername = strings.TrimPrefix(strings.TrimSpace(me.Username), "@")
			p.botID = me.ID
			p.mu.Unlock()
			err = p.client.call(ctx, "deleteWebhook", params{"drop_pending_updates": false}, nil)
		}
		start := time.Now()
		if err == nil {
			p.mu.Lock()
			p.state = "active"
			p.lastError = ""
			p.retryAt = 0
			p.mu.Unlock()
			w.heartbeat(ctx, p)
			var offset int64
			for ctx.Err() == nil {
				var updates []update
				err = p.client.call(ctx, "getUpdates", params{"offset": offset, "timeout": 45}, &updates)
				if err != nil {
					break
				}
				if time.Since(start) >= 30*time.Second {
					p.mu.Lock()
					p.failures = 0
					p.mu.Unlock()
				}
				for _, u := range updates {
					offset = max(offset, u.ID+1)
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
					}(u, prev, done, me.Username)
				}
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
	commands := make([]params, 0, len(menu))
	for _, entry := range menu {
		description := localizeText(locale, entry.Key)
		commands = append(commands, params{"command": entry.Command, "description": description})
	}
	args := params{"commands": commands}
	if reg.Locale != "default" {
		args["language_code"] = reg.Locale
	}
	for ctx.Err() == nil {
		call, cancel := context.WithTimeout(ctx, 10*time.Second)
		err := p.client.call(call, "setMyCommands", args, nil)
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
