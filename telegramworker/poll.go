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
	Language string `json:"language_code"`
}
type tgChat struct {
	ID                    int64
	Type, Username, Title string
	First                 string `json:"first_name"`
	Last                  string `json:"last_name"`
}
type message struct {
	ID       int64 `json:"message_id"`
	Chat     tgChat
	From     tgUser
	Text     string
	Entities []struct {
		Type   string
		Offset int
	}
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
type registration struct {
	Locale     string `json:"locale"`
	Registered bool   `json:"registered"`
	RetryAt    int64  `json:"retryAt"`
	Failures   int    `json:"-"`
}
type poller struct {
	client    *client
	cancel    context.CancelFunc
	done      chan struct{}
	mu        sync.Mutex
	state     string
	failures  int
	retryAt   int64
	lastError string
	commands  []registration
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
			slog.Warn("Telegram poller configuration unavailable")
		}
		pause(ctx, 10*time.Second)
	}
}
func (w *worker) heartbeat(ctx context.Context, p *poller) {
	p.mu.Lock()
	state := p.state
	var last any
	if p.lastError != "" {
		last = p.lastError
	}
	data, _ := json.Marshal(params{"state": state, "consecutiveFailures": p.failures, "nextRetryAt": p.retryAt, "lastError": last, "commands": p.commands})
	p.mu.Unlock()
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
		slog.Warn("Telegram heartbeat write failed", "bot", p.client.ID)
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
	for ctx.Err() == nil {
		var me tgUser
		probe, cancel := context.WithTimeout(ctx, 15*time.Second)
		err := p.client.call(probe, "getMe", params{}, &me)
		cancel()
		if err == nil {
			err = p.client.call(ctx, "deleteWebhook", params{"drop_pending_updates": true}, nil)
		}
		start := time.Now()
		if err == nil {
			p.mu.Lock()
			p.state = "active"
			p.lastError = ""
			p.retryAt = 0
			p.mu.Unlock()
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
					if err = w.command(ctx, p.client, me.Username, u); err != nil && ctx.Err() == nil {
						slog.Warn("Telegram command failed", "bot", p.client.ID, "update", u.ID)
					}
					offset = max(offset, u.ID+1)
				}
			}
		}
		if ctx.Err() != nil {
			return
		}
		p.mu.Lock()
		p.failures++
		delay := min(5<<min(p.failures-1, 6), 300)
		p.state = "degraded"
		p.retryAt = time.Now().Add(time.Duration(delay) * time.Second).UnixMilli()
		p.lastError = "Telegram poll failed"
		p.mu.Unlock()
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
	for ctx.Err() == nil {
		var commands []params
		for _, entry := range menu {
			description := entry.ZH
			if strings.HasPrefix(locale, "en") {
				description = entry.EN
			}
			commands = append(commands, params{"command": entry.Command, "description": description})
		}
		args := params{"commands": commands}
		if reg.Locale != "default" {
			args["language_code"] = reg.Locale
		}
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
