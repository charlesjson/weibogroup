package viewer

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"gorm.io/gorm"
	"weibogroup/internal/models"
	"weibogroup/internal/realtime"
)

const (
	realtimeIdlePollInterval = 2 * time.Second
	realtimeFastPollInterval = 350 * time.Millisecond
)

type viewerRealtime struct {
	ctx      context.Context
	cancel   context.CancelFunc
	bus      *realtime.Bus
	mu       sync.Mutex
	stopping bool
	peers    map[*realtimePeer]bool
	done     chan struct{}
	wg       sync.WaitGroup
}
type realtimePeer struct {
	s                *Server
	socket           *websocket.Conn
	owner, session   string
	token            int
	live             bool
	account, group   string
	hints            chan realtime.Event
	states           map[string]string
	reads            map[string]string
	jobs             map[string]string
	tails            map[string]string
	quotes           map[string]string
	windows          map[string]object
	tasks            map[string]string
	taskSubscription bool
	hasRunningAIJob  bool
	exports          map[string]exportCursor
	accountStates    map[string]string
}

func (s *Server) startRealtime() error {
	bus := s.events.bus
	ctx, cancel := context.WithCancel(context.Background())
	h := &viewerRealtime{ctx: ctx, cancel: cancel, bus: bus, peers: map[*realtimePeer]bool{}, done: make(chan struct{})}
	s.realtime = h
	s.mux.HandleFunc("GET /ws", s.websocket)
	s.mux.HandleFunc("GET /api/v1/chat/ws", s.websocket)
	go func() {
		defer close(h.done)
		for ctx.Err() == nil {
			sub, err := bus.Subscribe(ctx)
			if err == nil {
				for event := range sub.Events {
					h.mu.Lock()
					for p := range h.peers {
						select {
						case p.hints <- event:
						default:
						}
					}
					h.mu.Unlock()
				}
				sub.Close()
			}
			select {
			case <-ctx.Done():
				return
			case <-time.After(time.Second):
			}
		}
	}()
	return nil
}

// Shutdown must explicitly close hijacked connections; http.Server.Shutdown
// does not own them. No new peer can join after cancellation under this mutex.
func (s *Server) StopRealtime() {
	if h := s.realtime; h != nil {
		h.mu.Lock()
		h.stopping = true
		peers := make([]*realtimePeer, 0, len(h.peers))
		for p := range h.peers {
			peers = append(peers, p)
		}
		h.mu.Unlock()
		var closing sync.WaitGroup
		for _, p := range peers {
			closing.Add(1)
			go func() { defer closing.Done(); p.close(1001, "Server shutting down") }()
		}
		closing.Wait()
		// Send the close control frame before canceling peer contexts. Otherwise
		// an idle peer can observe cancellation and close TCP before code 1001.
		h.cancel()
		h.wg.Wait()
		<-h.done
	}
}

func (s *Server) websocketOrigin(r *http.Request) bool {
	scheme, host := "http", r.Host
	if r.TLS != nil {
		scheme = "https"
	}
	if _, trusted := s.ingress.client(r); trusted {
		first := func(name string) string { return strings.TrimSpace(strings.Split(r.Header.Get(name), ",")[0]) }
		if v := first("X-Forwarded-Proto"); v != "" {
			scheme = v
		}
		if v := first("X-Forwarded-Host"); v != "" {
			host = v
		}
		if port := first("X-Forwarded-Port"); port != "" && !(scheme == "https" && port == "443") && !(scheme == "http" && port == "80") {
			if _, _, err := net.SplitHostPort(host); err != nil {
				host = net.JoinHostPort(strings.Trim(host, "[]"), port)
			}
		}
	}
	expected, e := url.Parse(scheme + "://" + host)
	origin, err := url.Parse(r.Header.Get("Origin"))
	if err != nil || e != nil || origin.Host == "" || origin.User != nil {
		return false
	}
	canonical := func(u *url.URL) string {
		port := u.Port()
		if (u.Scheme == "https" && port == "443") || (u.Scheme == "http" && port == "80") {
			port = ""
		}
		return strings.ToLower(u.Scheme + "://" + u.Hostname() + ":" + port)
	}
	return canonical(origin) == canonical(expected)
}

func (s *Server) websocket(w http.ResponseWriter, r *http.Request) {
	req := &request{Request: r, routeMethod: "GET", q: viewerQuery(r.URL), w: w}
	id, err := s.authorize(req)
	if err == nil && r.URL.Path == "/ws" && !s.websocketOrigin(r) {
		err = apiError{403, "WEBSOCKET_ORIGIN_REJECTED", "WebSocket origin is not allowed"}
	}
	if err != nil {
		ae := apiError{500, "INTERNAL_ERROR", "Internal server error"}
		errors.As(err, &ae)
		send(w, ae.status, object{"code": ae.code, "error": ae.message})
		if id != 0 {
			s.audit(req, id, r.URL.Path, "", ae.status, ae.code, 0)
		}
		return
	}
	h := s.realtime
	h.mu.Lock()
	stopping := h.stopping || h.ctx.Err() != nil
	h.mu.Unlock()
	if stopping {
		send(w, 503, object{"error": "Server shutting down"})
		return
	}
	upgrade := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }, HandshakeTimeout: 10 * time.Second}
	ws, err := upgrade.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	p := &realtimePeer{s: s, socket: ws, owner: req.owner, token: id, session: digest(literalCookie(r, "wg_session")), live: req.q.Get("live") == "1" && id == 0, account: req.q.Get("accountId"), group: req.q.Get("groupId"), hints: make(chan realtime.Event, 32), states: map[string]string{}, reads: map[string]string{}, jobs: map[string]string{}, tails: map[string]string{}, quotes: map[string]string{}, windows: map[string]object{}, tasks: map[string]string{}, exports: map[string]exportCursor{}, accountStates: map[string]string{}, taskSubscription: req.q.Get("live") == "1" && req.q.Get("jobs") == "1" && id == 0}
	h.mu.Lock()
	if h.stopping || h.ctx.Err() != nil {
		h.mu.Unlock()
		p.close(1001, "Server shutting down")
		return
	}
	h.peers[p] = true
	h.wg.Add(1)
	h.mu.Unlock()
	go func() {
		defer h.wg.Done()
		defer func() { h.mu.Lock(); delete(h.peers, p); h.mu.Unlock() }()
		p.run(h.ctx)
	}()
	if id != 0 {
		s.audit(req, id, r.URL.Path, "", 101, "", 0)
	}
}

func (p *realtimePeer) close(code int, reason string) {
	_ = p.socket.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	p.socket.Close()
}
func (p *realtimePeer) send(value any) error {
	data, err := json.Marshal(value)
	if err != nil {
		return err
	}
	p.socket.SetWriteDeadline(time.Now().Add(2 * time.Second))
	if err = p.socket.WriteMessage(websocket.TextMessage, data); err != nil {
		p.close(1013, "Reconnect to catch up")
	}
	return err
}
func (p *realtimePeer) active(ctx context.Context) (bool, error) {
	now := time.Now().Unix()
	var count int64
	var err error
	db := p.s.gdb(ctx)
	if p.token != 0 {
		err = db.Table("api_tokens AS t").
			Joins("JOIN app_users AS u ON u.id = t.owner_user_id").
			Where("t.id = ? AND u.id = ? AND t.revoked_at IS NULL AND (t.expires_at IS NULL OR t.expires_at > ?) AND t.scopes @> '[\"api:read\"]'::jsonb AND u.status = 'active'", p.token, p.owner, now).
			Limit(1).
			Count(&count).Error
	} else {
		err = db.Table("user_sessions AS s").
			Joins("JOIN app_users AS u ON u.id = s.user_id").
			Where("s.token_hash = ? AND u.id = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND u.status = 'active'", p.session, p.owner, now).
			Limit(1).
			Count(&count).Error
	}
	return count > 0, err
}
func (p *realtimePeer) run(parent context.Context) {
	ctx, cancel := context.WithCancel(parent)
	defer cancel()
	defer p.socket.Close()
	reader := make(chan struct{})
	p.socket.SetReadLimit(1024 * 1024)
	p.socket.SetReadDeadline(time.Now().Add(60 * time.Second))
	p.socket.SetPongHandler(func(string) error { return p.socket.SetReadDeadline(time.Now().Add(60 * time.Second)) })
	go func() {
		defer close(reader)
		defer cancel()
		for {
			_, _, err := p.socket.ReadMessage()
			if err != nil {
				return
			}
			if p.token != 0 {
				p.close(1008, "Use HTTP to send chat messages")
				return
			}
		}
	}()
	defer func() { p.socket.Close(); <-reader }()
	ready := object{"type": "ready"}
	if p.live {
		ready["live"] = true
	}
	if err := p.refresh(ctx, true, nil); err != nil {
		return
	}
	if p.send(ready) != nil {
		return
	}
	pollInterval := realtimeIdlePollInterval
	if p.taskSubscription && p.hasRunningAIJob {
		pollInterval = realtimeFastPollInterval
	}
	tick, ping := time.NewTicker(pollInterval), time.NewTicker(30*time.Second)
	defer tick.Stop()
	defer ping.Stop()
	adjustPollInterval := func() {
		desired := realtimeIdlePollInterval
		if p.taskSubscription && p.hasRunningAIJob {
			desired = realtimeFastPollInterval
		}
		if desired != pollInterval {
			tick.Reset(desired)
			pollInterval = desired
		}
	}
	for {
		var hints []realtime.Event
		select {
		case <-ctx.Done():
			return
		case <-ping.C:
			if p.socket.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)) != nil {
				return
			}
			continue
		case event := <-p.hints:
			hints = append(hints, event)
			for draining := true; draining; {
				select {
				case next := <-p.hints:
					hints = append(hints, next)
				default:
					draining = false
				}
			}
		case <-tick.C:
		}
		if err := p.refresh(ctx, false, hints); err != nil {
			p.close(1013, "Reconnect to catch up")
			return
		}
		adjustPollInterval()
	}
}

// Hash only the bounded live window. Count/tail/quote-revision alone misses
// a same-MID recall or an asset repair, so duplicate-hint coalescing must also
// compare the presentation state actually sent to the browser.
func realtimeWindowRevisionSubq(db *gorm.DB, cfg messageFilterConfig) *gorm.DB {
	assetRevSub := db.Session(&gorm.Session{NewDB: true}).
		Model(&models.MessageAsset{}).
		Select("md5(COALESCE(jsonb_agg(jsonb_build_array(message_assets.asset_type, message_assets.asset_key, message_assets.url, message_assets.title, message_assets.raw_json) ORDER BY message_assets.asset_type, message_assets.id)::text, '[]'))").
		Where("message_assets.account_id = m.account_id AND message_assets.group_id = m.group_id AND message_assets.message_id = m.message_id")

	recentSub := applyMessageFilterToGorm(
		db.Session(&gorm.Session{NewDB: true}).
			Table("messages AS m").
			Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
			Where("m.account_id = g.account_id AND m.group_id = g.group_id AND m.is_deleted = 0"),
		cfg, "m",
	).
		Select("COALESCE(m.message_time, 0) AS message_time, m.message_id, m.content, m.message_kind, m.message_type, m.sub_type, m.media_type, m.sender_uid, m.sender_name, m.recall_status, m.is_recalled, m.is_system, m.quote, m.raw_json, u.screen_name, u.avatar_url, u.profile_url, (?) AS asset_revision", assetRevSub).
		Order(messageOrderDescExpr("m.")).
		Limit(21)

	return db.Session(&gorm.Session{NewDB: true}).
		Table("(?) AS recent", recentSub).
		Select("COALESCE(jsonb_object_agg(recent.message_id, md5(to_jsonb(recent)::text)), '{}'::jsonb)")
}

func (p *realtimePeer) refresh(parent context.Context, initial bool, hints []realtime.Event) error {
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	active, err := p.active(ctx)
	if err != nil {
		return err
	}
	if !active {
		p.close(1008, "Credential no longer active")
		return context.Canceled
	}
	db := p.s.gdb(ctx)
	type groupRow struct {
		AccountID       string  `gorm:"column:account_id"`
		GroupID         string  `gorm:"column:group_id"`
		QuoteRevision   int64   `gorm:"column:quote_revision"`
		MessageCount    int64   `gorm:"column:message_count"`
		ReadMessageID   *string `gorm:"column:read_message_id"`
		WindowRevision  []byte  `gorm:"column:window_revision"`
		LastMessageTime *int64  `gorm:"column:last_message_time"`
		NewestMessageID *string `gorm:"column:newest_message_id"`
	}
	filterCfg := p.s.loadMessageFilterConfig(ctx, p.owner)
	var windowExpr string
	var selectArgs []any
	if p.live && p.account != "" && p.group != "" {
		windowExpr = "CASE WHEN g.account_id = ? AND g.group_id = ? THEN (?) ELSE '{}'::jsonb END AS window_revision"
		selectArgs = []any{p.account, p.group, realtimeWindowRevisionSubq(db, filterCfg)}
	} else {
		windowExpr = `'{}'::jsonb AS window_revision`
	}
	selectArgs = append(selectArgs,
		groupVisibleMessagesSubq(db, filterCfg).Select("MAX(messages.message_time)"),
		groupVisibleMessagesSubq(db, filterCfg).Select("messages.message_id").Order(messageOrderDescExpr("messages.")).Limit(1),
	)
	var rows []groupRow
	err = db.Table("groups AS g").
		Joins("JOIN accounts AS a ON a.account_id = g.account_id").
		Joins("LEFT JOIN group_read_positions AS rp ON rp.owner_user_id = a.owner_user_id AND rp.account_id = g.account_id AND rp.group_id = g.group_id").
		Joins("LEFT JOIN group_message_counts AS c ON c.account_id = g.account_id AND c.group_id = g.group_id").
		Where("a.owner_user_id = ?", p.owner).
		Select(`g.account_id, g.group_id, g.quote_revision, COALESCE(c.message_count, 0) AS message_count, rp.message_id AS read_message_id, `+windowExpr+`,
			(?) AS last_message_time,
			(?) AS newest_message_id`, selectArgs...).
		Order("g.account_id, g.group_id").
		Scan(&rows).Error
	if err != nil {
		return err
	}
	next, reads := map[string]string{}, map[string]string{}
	for _, g := range rows {
		a, b := g.AccountID, g.GroupID
		var window object
		_ = json.Unmarshal(g.WindowRevision, &window)
		if window == nil {
			window = object{}
		}
		newestMID := ""
		if g.NewestMessageID != nil {
			newestMID = *g.NewestMessageID
		}
		read := ""
		if g.ReadMessageID != nil {
			read = *g.ReadMessageID
		}
		key := string(jsonBytes([]string{a, b}))
		sig := string(jsonBytes([]any{g.NewestMessageID, g.LastMessageTime, g.MessageCount, g.QuoteRevision, window}))
		next[key], reads[key] = sig, read
		quote := string(jsonBytes(g.QuoteRevision))
		quoteChanged := p.quotes[key] != "" && p.quotes[key] != quote
		p.quotes[key] = quote
		edited := false
		for id, revision := range window {
			if previous, ok := p.windows[key][id]; ok && previous != revision {
				edited = true
				break
			}
		}
		p.windows[key] = window
		force := false
		hintSource := ""
		for i := range hints {
			h := &hints[i]
			if h.AccountID != a || h.GroupID != b || h.Source == nil {
				continue
			}
			switch *h.Source {
			case "viewer-recall", "viewer-attitude", "quote-repair", "history-job":
				force = true
			}
			if h.Type == realtime.GroupUpdated && *h.Source != "read-position" {
				hintSource = *h.Source
			}
		}
		if initial || (!force && p.states[key] == sig && (!p.live || p.reads[key] == read)) {
			continue
		}
		event := object{"type": "group-updated", "accountId": a, "groupId": b, "source": "db-poll"}
		if g.NewestMessageID != nil {
			event["newestMessageId"] = *g.NewestMessageID
		}
		if g.LastMessageTime != nil {
			event["lastMessageTime"] = *g.LastMessageTime
		}
		if hintSource != "" {
			event["source"] = hintSource
		}
		if quoteChanged {
			event["source"] = "quote-repair"
		}
		if p.live {
			state, err := readStateGorm(ctx, db, p.owner, a, b, filterCfg)
			if isNotFound(err) {
				continue
			}
			if err != nil {
				return err
			}
			for k, v := range state {
				event[k] = v
			}
			event["messageCount"] = g.MessageCount
			if !force && p.states[key] == sig && p.reads[key] != read {
				event["source"] = "read-position"
			} else if p.account == a && p.group == b {
				q := url.Values{"accountId": {a}, "groupId": {b}, "limit": {"21"}}
				previous := p.tails[key]
				if !edited && previous != "" && previous != newestMID && event["source"] != "viewer-recall" && event["source"] != "viewer-attitude" && event["source"] != "quote-repair" {
					q.Set("afterMessageId", previous)
				}
				r := &request{Request: (&http.Request{URL: &url.URL{Path: "/api/ui/messages/window"}}).WithContext(ctx), owner: p.owner, q: q}
				result, err := p.s.messages(r)
				if err != nil {
					return err
				}
				messages := result.(object)["messages"].([]object)
				var before any
				if q.Has("afterMessageId") {
					before = previous
				} else if len(messages) == 21 {
					before = messages[0]["messageId"]
					messages = messages[1:]
				}
				if (!q.Has("afterMessageId") || len(messages) > 0 && len(messages) <= 20) && len(jsonBytes(messages)) <= 256*1024 {
					event["window"] = object{"previousMessageId": before, "messages": messages}
				}
				p.tails[key] = newestMID
			}
		}
		if err := p.send(event); err != nil {
			return err
		}
	}
	for key := range p.windows {
		if _, ok := next[key]; !ok {
			delete(p.windows, key)
			delete(p.quotes, key)
		}
	}
	for key := range p.tails {
		if _, ok := next[key]; !ok {
			delete(p.tails, key)
		}
	}
	p.states, p.reads = next, reads
	if p.token != 0 {
		return nil
	}
	now := time.Now().Unix()
	type jobRow struct {
		ID           int64   `gorm:"column:id"`
		AccountID    string  `gorm:"column:account_id"`
		GroupID      string  `gorm:"column:group_id"`
		Status       string  `gorm:"column:status"`
		FetchedCount int64   `gorm:"column:fetched_count"`
		SavedCount   int64   `gorm:"column:saved_count"`
		Exhausted    bool    `gorm:"column:exhausted"`
		CursorMid    *string `gorm:"column:cursor_mid"`
		Error        *string `gorm:"column:error"`
	}
	var jobRows []jobRow
	err = db.Table("history_jobs AS j").
		Joins("JOIN accounts AS a ON a.account_id = j.account_id").
		Where("a.owner_user_id = ? AND (j.updated_at > ? OR j.status IN ('queued','running','paused','canceling'))", p.owner, now-30).
		Select("j.id, j.account_id, j.group_id, j.status, j.fetched_count, j.saved_count, j.exhausted <> 0 AS exhausted, j.cursor_mid, j.error").
		Order("j.updated_at, j.id").
		Scan(&jobRows).Error
	if err != nil {
		return err
	}
	nextJobs := map[string]string{}
	for _, jr := range jobRows {
		job := object{
			"id":           jr.ID,
			"accountId":    jr.AccountID,
			"groupId":      jr.GroupID,
			"status":       jr.Status,
			"fetchedCount": jr.FetchedCount,
			"savedCount":   jr.SavedCount,
			"exhausted":    jr.Exhausted,
		}
		if jr.CursorMid != nil {
			job["cursorMid"] = *jr.CursorMid
		}
		if jr.Error != nil {
			job["error"] = *jr.Error
		}
		key := string(jsonBytes(jr.ID))
		sig := string(jsonBytes(job))
		nextJobs[key] = sig
		if initial || p.jobs[key] == sig {
			continue
		}
		job["type"] = "history-job-updated"
		if err := p.send(job); err != nil {
			return err
		}
	}
	p.jobs = nextJobs
	if p.taskSubscription {
		var taskRows []aiTaskRow
		err = db.Model(&models.AIAnalysisJob{}).
			Where("owner_user_id = ? AND (updated_at >= ? OR status IN ('queued','running'))", p.owner, now-30).
			Select("id, account_id, group_id, status, processed_chunks, total_chunks, reasoning_content, content, thinking_duration_ms").
			Order("updated_at, id").
			Scan(&taskRows).Error
		if err != nil {
			return err
		}
		next := map[string]string{}
		running := false
		for _, tr := range taskRows {
			if tr.Status == "running" {
				running = true
			}
			stage := computeAITaskStage(tr.Status, tr.ProcessedChunks, tr.TotalChunks, tr.ReasoningContent, tr.Content)
			fp := aiTaskFingerprint(tr, stage)
			next[tr.ID] = fp
			if initial || p.tasks[tr.ID] == fp {
				continue
			}
			if err := p.send(buildAITaskEvent(tr, stage)); err != nil {
				return err
			}
		}
		p.tasks = next
		p.hasRunningAIJob = running
	}
	type healthRow struct {
		AccountID     string `gorm:"column:account_id"`
		Online        bool   `gorm:"column:online"`
		SessionStatus string `gorm:"column:session_status"`
	}
	var healthRows []healthRow
	err = db.Table("accounts AS a").
		Joins("LEFT JOIN worker_heartbeats AS h ON h.worker_key = COALESCE(NULLIF(a.config_id, ''), a.account_id)").
		Where("a.owner_user_id = ?", p.owner).
		Select("a.account_id, COALESCE(? - h.last_beat_at <= 90, false) AS online, a.session_status", now).
		Scan(&healthRows).Error
	if err != nil {
		return err
	}
	ownedAccounts := make(map[string]bool, len(healthRows))
	for _, hr := range healthRows {
		ownedAccounts[hr.AccountID] = true
	}
	if p.taskSubscription {
		if err := p.exportProgress(initial, ownedAccounts); err != nil {
			return err
		}
	}
	nextAccounts := map[string]string{}
	for _, hr := range healthRows {
		account := object{
			"accountId":     hr.AccountID,
			"online":        hr.Online,
			"sessionStatus": hr.SessionStatus,
		}
		key := hr.AccountID
		sig := string(jsonBytes(account))
		nextAccounts[key] = sig
		if initial || p.accountStates[key] == sig {
			continue
		}
		account["type"] = "account-status"
		if err := p.send(account); err != nil {
			return err
		}
	}
	p.accountStates = nextAccounts
	var seenAccountHints map[string]bool
	for i := range hints {
		h := &hints[i]
		if h.Type != realtime.AccountStatus || !ownedAccounts[h.AccountID] {
			continue
		}
		sig := string(jsonBytes(h))
		if seenAccountHints == nil {
			seenAccountHints = make(map[string]bool)
		}
		if seenAccountHints[sig] {
			continue
		}
		seenAccountHints[sig] = true
		if err := p.send(h); err != nil {
			return err
		}
	}
	return nil
}

type aiTaskRow struct {
	ID                 string  `gorm:"column:id"`
	AccountID          string  `gorm:"column:account_id"`
	GroupID            string  `gorm:"column:group_id"`
	Status             string  `gorm:"column:status"`
	ProcessedChunks    int64   `gorm:"column:processed_chunks"`
	TotalChunks        int64   `gorm:"column:total_chunks"`
	ReasoningContent   *string `gorm:"column:reasoning_content"`
	Content            *string `gorm:"column:content"`
	ThinkingDurationMS *int64  `gorm:"column:thinking_duration_ms"`
}

func computeAITaskStage(status string, processedChunks, totalChunks int64, reasoningContent, content *string) string {
	if totalChunks > 0 && processedChunks < totalChunks {
		return "mapping"
	}
	if content != nil && *content != "" {
		return "answering"
	}
	if (reasoningContent != nil && *reasoningContent != "") || status == "running" {
		return "thinking"
	}
	return ""
}

func nullableTextHash(p *string) string {
	if p == nil {
		return "nil"
	}
	sum := sha256.Sum256([]byte(*p))
	return fmt.Sprintf("%d:%s", len(*p), hex.EncodeToString(sum[:]))
}

func aiTaskFingerprint(tr aiTaskRow, stage string) string {
	durStr := "nil"
	if tr.ThinkingDurationMS != nil {
		durStr = fmt.Sprintf("%d", *tr.ThinkingDurationMS)
	}
	raw := fmt.Sprintf("%s|%s|%s|%d/%d|%s|%s|%s|%s",
		tr.AccountID, tr.GroupID, tr.Status, tr.ProcessedChunks, tr.TotalChunks,
		stage, nullableTextHash(tr.ReasoningContent), nullableTextHash(tr.Content), durStr)
	sum := sha256.Sum256([]byte(raw))
	return hex.EncodeToString(sum[:])
}

func buildAITaskEvent(tr aiTaskRow, stage string) object {
	ev := object{
		"type":               "task-updated",
		"task":               "ai",
		"id":                 tr.ID,
		"accountId":          tr.AccountID,
		"groupId":            tr.GroupID,
		"status":             tr.Status,
		"processedChunks":    tr.ProcessedChunks,
		"totalChunks":        tr.TotalChunks,
		"reasoningContent":   nil,
		"content":            nil,
		"thinkingDurationMs": nil,
	}
	if stage != "" {
		ev["stage"] = stage
	}
	if tr.ReasoningContent != nil {
		ev["reasoningContent"] = *tr.ReasoningContent
	}
	if tr.Content != nil {
		ev["content"] = *tr.Content
	}
	if tr.ThinkingDurationMS != nil {
		ev["thinkingDurationMs"] = *tr.ThinkingDurationMS
	}
	return ev
}
