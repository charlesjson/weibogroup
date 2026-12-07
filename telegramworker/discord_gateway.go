package main

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"math/rand/v2"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"
	"golang.org/x/net/proxy"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
)

type discordRunner struct {
	client             *discordClient
	cancel             context.CancelFunc
	done               chan struct{}
	mu                 sync.Mutex
	state              string
	failures           int
	retryAt            int64
	lastError          string
	commandsRegistered bool
	registeredAppID    string
	registeredLocale   string
}

type gatewayPayload struct {
	Op int             `json:"op"`
	D  json.RawMessage `json:"d"`
	S  *int64          `json:"s,omitempty"`
	T  string          `json:"t,omitempty"`
}

func (w *worker) discordSupervisors(ctx context.Context) {
	running := map[int]*discordRunner{}
	defer func() {
		for _, r := range running {
			r.cancel()
		}
		for _, r := range running {
			<-r.done
		}
	}()
	for ctx.Err() == nil {
		bots, err := listEnabledBots(ctx, w.db, "discord")
		desired := map[int]bot{}
		tokens := map[string]bool{}
		if err == nil {
			for _, b := range bots {
				if b.Token != "" && !tokens[b.Token] {
					desired[b.ID] = b
					tokens[b.Token] = true
				}
			}
			w.pruneDiscordClients(desired)
			for id, r := range running {
				if desired[id] != r.client.bot {
					r.cancel()
					<-r.done
					delete(running, id)
				}
			}
			for id, b := range desired {
				if running[id] == nil {
					rctx, cancel := context.WithCancel(ctx)
					r := &discordRunner{
						client: newDiscordClient(b),
						cancel: cancel,
						done:   make(chan struct{}),
						state:  "starting",
					}
					running[id] = r
					go w.runDiscordSession(rctx, r)
				}
				w.discordHeartbeat(ctx, running[id])
			}
		} else if ctx.Err() == nil {
			slog.Warn("Discord configuration poll unavailable")
		}
		pause(ctx, 10*time.Second)
	}
}

func (w *worker) discordHeartbeat(ctx context.Context, r *discordRunner) {
	if w.db == nil {
		return
	}
	r.mu.Lock()
	state := r.state
	var last any
	if r.lastError != "" {
		last = r.lastError
	}
	data, _ := json.Marshal(params{
		"state":               state,
		"consecutiveFailures": r.failures,
		"nextRetryAt":         r.retryAt,
		"lastError":           last,
	})
	r.mu.Unlock()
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
		WorkerKey:     fmt.Sprintf("discord-bot:%d", r.client.ID),
		Owner:         r.client.Owner,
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
		slog.Warn("Discord heartbeat write failed", "configId", r.client.ID)
	}
}

func discordWSDialer(proxyURL *url.URL) *websocket.Dialer {
	dialer := &websocket.Dialer{
		HandshakeTimeout: 20 * time.Second,
	}
	if proxyURL == nil {
		return dialer
	}
	if proxyURL.Scheme == "http" || proxyURL.Scheme == "https" {
		dialer.Proxy = http.ProxyURL(proxyURL)
		return dialer
	}
	if proxyURL.Scheme == "socks5" || proxyURL.Scheme == "socks5h" {
		var auth *proxy.Auth
		if proxyURL.User != nil {
			pwd, _ := proxyURL.User.Password()
			auth = &proxy.Auth{User: proxyURL.User.Username(), Password: pwd}
		}
		if d, err := proxy.SOCKS5("tcp", proxyURL.Host, auth, &net.Dialer{Timeout: 20 * time.Second}); err == nil {
			if ctxDialer, ok := d.(proxy.ContextDialer); ok {
				dialer.NetDialContext = ctxDialer.DialContext
			} else {
				dialer.NetDialContext = func(_ context.Context, network, addr string) (net.Conn, error) {
					return d.Dial(network, addr)
				}
			}
		}
	}
	return dialer
}

func gatewayWSURL(base string) string {
	trimmed := strings.TrimRight(strings.TrimSpace(base), "/")
	sep := "?"
	if strings.Contains(trimmed, "?") {
		sep = "&"
	}
	return trimmed + sep + "v=10&encoding=json"
}

func (w *worker) runDiscordSession(ctx context.Context, r *discordRunner) {
	defer close(r.done)
	defer r.client.http.CloseIdleConnections()

	for ctx.Err() == nil {
		err := w.connectDiscordGateway(ctx, r)
		if ctx.Err() != nil {
			return
		}
		errText := "Discord gateway disconnected"
		if err != nil {
			errText = truncate(redactSecrets(err.Error(), r.client.Token, r.client.Password), 240)
		}
		r.mu.Lock()
		r.failures++
		delay := min(5<<min(r.failures-1, 6), 300)
		r.state = "degraded"
		r.retryAt = time.Now().Add(time.Duration(delay) * time.Second).UnixMilli()
		r.lastError = errText
		r.mu.Unlock()
		slog.Warn("Discord gateway session ended, retrying", "configId", r.client.ID, "retrySec", delay, "error", errText)
		w.discordHeartbeat(ctx, r)
		pause(ctx, time.Duration(delay)*time.Second)
	}
}

func (w *worker) connectDiscordGateway(ctx context.Context, r *discordRunner) error {
	gwURL, err := r.client.getGatewayBot(ctx)
	if err != nil {
		return err
	}
	dialer := discordWSDialer(r.client.proxyURL)
	conn, _, err := dialer.DialContext(ctx, gatewayWSURL(gwURL), http.Header{
		"User-Agent": []string{"DiscordBot (https://github.com/weibogroup, 1.0)"},
	})
	if err != nil {
		return fmt.Errorf("gateway dial failed: %w", err)
	}
	conn.SetReadLimit(8 << 20)

	sessCtx, cancelSess := context.WithCancel(ctx)
	var hbWg sync.WaitGroup
	var taskWg sync.WaitGroup
	defer func() {
		// Cancel session and close socket before waiting so heartbeat/task goroutines exit immediately.
		cancelSess()
		_ = conn.Close()
		hbWg.Wait()
		taskWg.Wait()
	}()

	var writeMu sync.Mutex
	writeJSON := func(v any) error {
		writeMu.Lock()
		defer writeMu.Unlock()
		_ = conn.SetWriteDeadline(time.Now().Add(15 * time.Second))
		return conn.WriteJSON(v)
	}

	// Ensure context cancellation interrupts blocking ReadJSON promptly.
	go func() {
		<-sessCtx.Done()
		_ = conn.Close()
	}()

	var lastSeq atomic.Int64
	lastSeq.Store(-1)
	var acked atomic.Bool
	acked.Store(true)

	sendHeartbeat := func() error {
		seq := lastSeq.Load()
		var d any
		if seq >= 0 {
			d = seq
		}
		return writeJSON(params{"op": 1, "d": d})
	}

	startHeartbeat := func(intervalMs int) {
		if intervalMs <= 0 {
			intervalMs = 41250
		}
		interval := time.Duration(intervalMs) * time.Millisecond
		hbWg.Add(1)
		go func() {
			defer hbWg.Done()
			jitter := time.Duration(float64(interval) * rand.Float64())
			if !pause(sessCtx, jitter) {
				return
			}
			for sessCtx.Err() == nil {
				if !acked.Load() {
					slog.Warn("Discord gateway heartbeat ACK missed, reconnecting", "configId", r.client.ID)
					cancelSess()
					return
				}
				acked.Store(false)
				if err := sendHeartbeat(); err != nil {
					cancelSess()
					return
				}
				if !pause(sessCtx, interval) {
					return
				}
			}
		}()
	}

	interactionSem := make(chan struct{}, 6)

	for sessCtx.Err() == nil {
		var msg gatewayPayload
		if err := conn.ReadJSON(&msg); err != nil {
			return err
		}
		if msg.S != nil {
			lastSeq.Store(*msg.S)
		}
		switch msg.Op {
		case 10: // Hello
			var hello struct {
				HeartbeatInterval int `json:"heartbeat_interval"`
			}
			if err := json.Unmarshal(msg.D, &hello); err != nil {
				return err
			}
			startHeartbeat(hello.HeartbeatInterval)
			// Guilds (1<<0) | GuildMessages (1<<9) | DirectMessages (1<<12)
			const intents = (1 << 0) | (1 << 9) | (1 << 12)
			if err := writeJSON(params{
				"op": 2,
				"d": params{
					"token":   r.client.Token,
					"intents": intents,
					"properties": params{
						"os":      "linux",
						"browser": "weibogroup",
						"device":  "weibogroup",
					},
				},
			}); err != nil {
				return err
			}
		case 1: // Heartbeat request
			if err := sendHeartbeat(); err != nil {
				return err
			}
		case 11: // Heartbeat ACK
			acked.Store(true)
		case 7: // Reconnect
			return fmt.Errorf("gateway requested reconnect")
		case 9: // Invalid Session
			return fmt.Errorf("gateway invalid session")
		case 0: // Dispatch
			switch msg.T {
			case "READY":
				var ready struct {
					Application *struct {
						ID string `json:"id"`
					} `json:"application"`
				}
				_ = json.Unmarshal(msg.D, &ready)
				appID := strings.TrimSpace(r.client.ApplicationID)
				if appID == "" && ready.Application != nil {
					appID = strings.TrimSpace(ready.Application.ID)
				}
				r.mu.Lock()
				r.state = "active"
				r.failures = 0
				r.retryAt = 0
				r.lastError = ""
				needRegister := appID != "" && (!r.commandsRegistered || r.registeredAppID != appID || r.registeredLocale != r.client.Locale)
				r.mu.Unlock()
				w.discordHeartbeat(sessCtx, r)
				slog.Info("Discord gateway client ready", "configId", r.client.ID, "label", r.client.Label)
				taskWg.Add(1)
				go func(aid string, register bool) {
					defer taskWg.Done()
					if register {
						if err := r.client.registerCommands(sessCtx, aid, r.client.Locale); err != nil {
							if sessCtx.Err() == nil {
								slog.Warn("Discord slash-command registration failed", "configId", r.client.ID, "error", err)
							}
						} else {
							r.mu.Lock()
							r.commandsRegistered = true
							r.registeredAppID = aid
							r.registeredLocale = r.client.Locale
							r.mu.Unlock()
						}
					}
					if w.db != nil {
						w.backfillDiscordTargets(sessCtx, r.client)
					}
				}(appID, needRegister)
			case "INTERACTION_CREATE":
				rawCopy := append(json.RawMessage(nil), msg.D...)
				taskWg.Add(1)
				go func() {
					defer taskWg.Done()
					select {
					case interactionSem <- struct{}{}:
						defer func() { <-interactionSem }()
					case <-sessCtx.Done():
						return
					}
					cmdCtx, cancelCmd := context.WithTimeout(sessCtx, 20*time.Second)
					defer cancelCmd()
					w.handleDiscordInteraction(cmdCtx, r.client, rawCopy)
				}()
			}
		}
	}
	return sessCtx.Err()
}
