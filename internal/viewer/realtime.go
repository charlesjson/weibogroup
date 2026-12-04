package viewer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"weibogroup/internal/realtime"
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
	defer h.mu.Unlock()
	if h.stopping || h.ctx.Err() != nil {
		send(w, 503, object{"error": "Server shutting down"})
		return
	}
	upgrade := websocket.Upgrader{CheckOrigin: func(*http.Request) bool { return true }, HandshakeTimeout: 10 * time.Second}
	ws, err := upgrade.Upgrade(w, r, nil)
	if err != nil {
		return
	}
	p := &realtimePeer{s: s, socket: ws, owner: req.owner, token: id, session: digest(literalCookie(r, "wg_session")), live: req.q.Get("live") == "1" && id == 0, account: req.q.Get("accountId"), group: req.q.Get("groupId"), hints: make(chan realtime.Event, 32), states: map[string]string{}, reads: map[string]string{}, jobs: map[string]string{}, tails: map[string]string{}, quotes: map[string]string{}, windows: map[string]object{}, tasks: map[string]string{}, exports: map[string]exportCursor{}, accountStates: map[string]string{}, taskSubscription: req.q.Get("live") == "1" && req.q.Get("jobs") == "1" && id == 0}
	h.peers[p] = true
	h.wg.Add(1)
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
	var active bool
	query := `select exists(select 1 from user_sessions s join app_users u on u.id=s.user_id where s.token_hash=$1 and u.id=$2 and s.revoked_at is null and s.expires_at>` + epoch + ` and u.status='active')`
	var key any = p.session
	if p.token != 0 {
		key = p.token
		query = `select exists(select 1 from api_tokens t join app_users u on u.id=t.owner_user_id where t.id=$1 and u.id=$2 and t.revoked_at is null and (t.expires_at is null or t.expires_at>` + epoch + `) and t.scopes @> '["api:read"]'::jsonb and u.status='active')`
	}
	err := p.s.db.QueryRowContext(ctx, query, key, p.owner).Scan(&active)
	return active, err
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
	tick, ping := time.NewTicker(2*time.Second), time.NewTicker(30*time.Second)
	defer tick.Stop()
	defer ping.Stop()
	for {
		var hint *realtime.Event
		select {
		case <-ctx.Done():
			return
		case <-ping.C:
			if p.socket.WriteControl(websocket.PingMessage, nil, time.Now().Add(time.Second)) != nil {
				return
			}
			continue
		case event := <-p.hints:
			hint = &event
		case <-tick.C:
		}
		if err := p.refresh(ctx, false, hint); err != nil {
			p.close(1013, "Reconnect to catch up")
			return
		}
	}
}

// Hash only the bounded live window. Count/tail/quote-revision alone misses
// a same-MID recall or an asset repair, so duplicate-hint coalescing must also
// compare the presentation state actually sent to the browser.
var realtimeWindowRevision = `(select coalesce(jsonb_object_agg(recent.message_id,md5(to_jsonb(recent)::text)),'{}'::jsonb) from (
 select coalesce(m.message_time,0) message_time,m.message_id,m.content,m.message_kind,m.message_type,m.sub_type,m.media_type,m.sender_uid,m.sender_name,m.recall_status,m.is_recalled,m.is_system,m.quote,m.raw_json,u.screen_name,u.avatar_url,u.profile_url,
 (select md5(coalesce(jsonb_agg(jsonb_build_array(ma.asset_type,ma.asset_key,ma.url,ma.title,ma.raw_json) order by ma.asset_type,ma.id)::text,'[]')) from message_assets ma where ma.account_id=m.account_id and ma.group_id=m.group_id and ma.message_id=m.message_id) asset_revision
 from messages m left join users u on u.account_id=m.account_id and u.uid=m.sender_uid
 where m.account_id=g.account_id and m.group_id=g.group_id and m.is_deleted=0
 order by coalesce(m.message_time,0) desc,` + midOrder("m.message_id") + ` desc,m.message_id desc limit 21) recent)`

func (p *realtimePeer) refresh(parent context.Context, initial bool, hint *realtime.Event) error {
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
	rows, err := p.s.rows(ctx, `select g.account_id "accountId",g.group_id "groupId",g.quote_revision "quoteRevision",coalesce(c.message_count,0) "messageCount",rp.message_id "readMessageId",`+realtimeWindowRevision+` "windowRevision",
 (select max(m.message_time) from messages m where m.account_id=g.account_id and m.group_id=g.group_id and m.is_deleted=0) "lastMessageTime",
 (select m.message_id from messages m where m.account_id=g.account_id and m.group_id=g.group_id and m.is_deleted=0 order by coalesce(m.message_time,0) desc,`+midOrder("m.message_id")+` desc,m.message_id desc limit 1) "newestMessageId"`+groupJoin+`
 left join group_message_counts c on c.account_id=g.account_id and c.group_id=g.group_id where a.owner_user_id=$1 order by g.account_id,g.group_id`, p.owner)
	if err != nil {
		return err
	}
	next, reads := map[string]string{}, map[string]string{}
	for _, g := range rows {
		a, b := txt(g["accountId"]), txt(g["groupId"])
		key := string(jsonBytes([]string{a, b}))
		sig := string(jsonBytes([]any{g["newestMessageId"], g["lastMessageTime"], g["messageCount"], g["quoteRevision"], g["windowRevision"]}))
		read := txt(g["readMessageId"])
		next[key], reads[key] = sig, read
		quote := string(jsonBytes(g["quoteRevision"]))
		quoteChanged := p.quotes[key] != "" && p.quotes[key] != quote
		p.quotes[key] = quote
		window := obj(g["windowRevision"])
		edited := false
		for id, revision := range window {
			if previous, ok := p.windows[key][id]; ok && previous != revision {
				edited = true
				break
			}
		}
		p.windows[key] = window
		force := hint != nil && hint.AccountID == a && hint.GroupID == b && hint.Source != nil && (*hint.Source == "viewer-recall" || *hint.Source == "quote-repair" || *hint.Source == "history-job")
		if initial || (!force && p.states[key] == sig && (!p.live || p.reads[key] == read)) {
			continue
		}
		event := object{"type": "group-updated", "accountId": a, "groupId": b, "source": "db-poll"}
		if g["newestMessageId"] != nil {
			event["newestMessageId"] = g["newestMessageId"]
		}
		if g["lastMessageTime"] != nil {
			event["lastMessageTime"] = g["lastMessageTime"]
		}
		if hint != nil && hint.Type == realtime.GroupUpdated && hint.AccountID == a && hint.GroupID == b && hint.Source != nil && *hint.Source != "read-position" {
			event["source"] = *hint.Source
		}
		if quoteChanged {
			event["source"] = "quote-repair"
		}
		if p.live {
			state, err := readState(ctx, p.s.db, p.owner, a, b)
			if errors.Is(err, sql.ErrNoRows) {
				continue
			}
			if err != nil {
				return err
			}
			for k, v := range state {
				event[k] = v
			}
			event["messageCount"] = g["messageCount"]
			if !force && p.states[key] == sig && p.reads[key] != read {
				event["source"] = "read-position"
			} else if p.account == a && p.group == b {
				q := url.Values{"accountId": {a}, "groupId": {b}, "limit": {"21"}}
				previous := p.tails[key]
				if !edited && previous != "" && previous != txt(g["newestMessageId"]) && event["source"] != "viewer-recall" && event["source"] != "quote-repair" {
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
				p.tails[key] = txt(g["newestMessageId"])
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
	p.states, p.reads = next, reads
	if p.token != 0 {
		return nil
	}
	jobs, err := p.s.rows(ctx, `select j.id,j.account_id "accountId",j.group_id "groupId",j.status,j.fetched_count "fetchedCount",j.saved_count "savedCount",j.exhausted<>0 exhausted,j.cursor_mid "cursorMid",j.error from history_jobs j join accounts a using(account_id) where a.owner_user_id=$1 and (j.updated_at>`+epoch+`-30 or j.status in ('queued','running','paused','canceling')) order by j.updated_at,j.id`, p.owner)
	if err != nil {
		return err
	}
	nextJobs := map[string]string{}
	for _, job := range jobs {
		for k, v := range job {
			if v == nil {
				delete(job, k)
			}
		}
		key := string(jsonBytes(job["id"]))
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
	if p.taskSubscription && !initial {
		tasks, err := p.s.rows(ctx, `select id,account_id "accountId",group_id "groupId",status,processed_chunks "processedChunks",total_chunks "totalChunks" from ai_analysis_jobs where owner_user_id=$1 and updated_at>=`+epoch+`-30 order by updated_at,id`, p.owner)
		if err != nil {
			return err
		}
		next := map[string]string{}
		for _, task := range tasks {
			key := txt(task["id"])
			sig := string(jsonBytes(task))
			next[key] = sig
			if p.tasks[key] == sig {
				continue
			}
			task["type"], task["task"] = "task-updated", "ai"
			if err := p.send(task); err != nil {
				return err
			}
		}
		p.tasks = next
	}
	if p.taskSubscription {
		if err := p.exportProgress(ctx, initial); err != nil {
			return err
		}
	}
	health, err := p.s.rows(ctx, `select a.account_id "accountId",coalesce(`+epoch+`-h.last_beat_at<=90,false) online,a.session_status "sessionStatus" from accounts a left join worker_heartbeats h on h.worker_key=coalesce(nullif(a.config_id,''),a.account_id) where a.owner_user_id=$1`, p.owner)
	if err != nil {
		return err
	}
	nextAccounts := map[string]string{}
	for _, account := range health {
		key := txt(account["accountId"])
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
	if hint != nil && hint.Type == realtime.AccountStatus {
		var owned bool
		if err := p.s.db.QueryRowContext(ctx, "select exists(select 1 from accounts where owner_user_id=$1 and account_id=$2)", p.owner, hint.AccountID).Scan(&owned); err != nil {
			return err
		}
		if owned {
			return p.send(hint)
		}
	}
	return nil
}
