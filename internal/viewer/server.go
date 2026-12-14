package viewer

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httputil"

	"net/url"
	"os"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lib/pq"
	"gorm.io/gorm"

	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
)

type object = map[string]any
type apiError struct {
	status        int
	code, message string
}

func (e apiError) Error() string   { return e.message }
func invalid(message string) error { return apiError{400, "INVALID_REQUEST", message} }

type Server struct {
	orm                  *gorm.DB
	auditor              *tokenAuditBuffer
	cfg                  workerconfig.Application
	location             *time.Location
	groups               map[string]bool
	fallback             http.Handler
	mux                  *http.ServeMux
	public, docs         string
	exportDirectory      string
	shadow               bool
	schemas              map[string]contract
	registrationError    error
	unread               unreadCache
	ingress              ingressPeers
	limiter              *authLimiter
	oidc                 *issuerClient
	stopPrune            context.CancelFunc
	pruneDone            chan struct{}
	realtime             *viewerRealtime
	events               *viewerEvents
	media                *mediaProxy
	legacyMedia          *mediaProxy
	workerRPC            *workerRPCClient
	analysisRPC          analysisSubmitter
	exports              *exportJobManager
	semantic             *semanticService
	aiScheduler          *aiSummaryScheduler
	browserLogins        *browserLoginManager
	chatSlots            chan struct{}
	draining             atomic.Bool
	emojiManifestPath    string
	emojiMu              sync.RWMutex
	emojiSyncMu          sync.Mutex
	emojiCache           *emojiManifestState
	msgFilterMu          sync.RWMutex
	msgFilterCache       map[string]cachedMessageFilter
	specialFollowMu      sync.RWMutex
	specialFollowCache   map[string]cachedSpecialFollows
	webIMSessionOverride func(ctx context.Context, owner, accountID string) (dmSessionRow, error)
}
type request struct {
	receiptOnly    bool // Legacy routing may inspect receipts but never admit a write.
	filterRuleID   int
	includeDeleted bool
	mediaLimit     int
	routeMethod    string // Registered GET also handles wire HEAD; audit keeps the wire method.
	*http.Request
	owner  string
	status int
	q      url.Values
	body   object
	w      http.ResponseWriter
}
type endpoint func(*request) (any, error)

func New(db *sql.DB, cfg workerconfig.Application, groups, legacy, ingress, public, docs string, shadow bool) (*Server, error) {
	s := &Server{cfg: cfg, groups: map[string]bool{}, mux: http.NewServeMux(), public: public, docs: docs, shadow: shadow, chatSlots: make(chan struct{}, 2)}
	var err error
	if db != nil {
		s.orm, err = workerconfig.OpenGorm(db)
		if err != nil {
			return nil, err
		}
	}
	s.location, err = cfg.Location()
	if err != nil {
		return nil, err
	}
	for _, g := range strings.Split(groups, ",") {
		switch g {
		case "identity", "account-management", "read-state", "history-control", "chat-write", "notification-rules", "notification-targets", "notification-admin", "message-management", "exports", "semantic-search", "ai", "read-post", "realtime", "media", "health", "docs", "static", "directory", "history", "messages", "unread":
			s.groups[g] = true
		case "legacy":
		default:
			return nil, fmt.Errorf("unknown route group %q", g)
		}
	}
	writes := s.groups["identity"] || s.groups["account-management"] || s.groups["read-state"] || s.groups["history-control"] || s.groups["chat-write"] || s.groups["notification-rules"] || s.groups["notification-targets"] || s.groups["notification-admin"] || s.groups["message-management"] || s.groups["exports"] || s.groups["semantic-search"] || s.groups["ai"] || s.groups["read-post"]
	if shadow && writes {
		return nil, errors.New("shadow mode requires read-only route groups")
	}
	if s.orm != nil && !shadow && (s.groups["message-management"] || s.groups["messages"] || s.groups["read-state"]) {
		if err := ensureORMTable(s.orm, &models.MessageFilterSetting{}); err != nil {
			return nil, err
		}
		if err := ensureORMTable(s.orm, &models.SpecialFollow{}); err != nil {
			return nil, err
		}
	}
	if s.orm != nil && !shadow && (s.groups["messages"] || s.groups["read-state"]) {
		if err := ensureORMTable(s.orm, &models.SpecialFollowRead{}); err != nil {
			return nil, err
		}
	}
	s.ingress, err = parseIngress(ingress)
	if err != nil {
		return nil, err
	}
	if groups == "legacy" && legacy == "" {
		return nil, errors.New("legacy route selection requires -legacy-url")
	}
	if shadow && legacy != "" {
		return nil, errors.New("shadow reads require a direct viewer without upstream forwarding")
	}
	if legacy != "" {
		u, err := url.Parse(legacy)
		if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") || u.User != nil {
			return nil, errors.New("invalid legacy-url")
		}
		var proxy http.Handler
		proxy, err = legacyProxy(u, ingress)
		if err != nil {
			return nil, err
		}
		s.fallback = http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			mapped := &httputil.ProxyRequest{In: r, Out: r.Clone(r.Context())}
			mapped.SetURL(u)
			if s.guardLegacyMedia(w, mapped.Out) {
				return
			}
			if s.guardSendReceipt(w, mapped.Out) {
				return
			}
			proxy.ServeHTTP(w, r)
		})
	}
	if (db != nil && legacy != "") || writes || (s.groups["directory"] || s.groups["messages"] || s.groups["unread"] || s.groups["history"] || s.groups["media"]) {
		s.schemas, err = loadRequestContracts(docs)
		if err != nil {
			return nil, err
		}
	}
	if s.groups["health"] {
		s.mux.HandleFunc("GET /health/live", func(w http.ResponseWriter, r *http.Request) { send(w, 200, object{"ok": true}) })
		s.mux.HandleFunc("GET /health/ready", func(w http.ResponseWriter, r *http.Request) {
			if err := s.pingDB(r.Context()); err != nil {
				send(w, 503, object{"ok": false, "error": "database unavailable"})
				return
			}
			send(w, 200, object{"ok": true})
		})
	}
	for _, p := range []string{"/api/ui", "/api/v1"} {
		for path, fn := range map[string]endpoint{"/accounts": s.accounts, "/groups": s.groupList, "/accounts/{accountId}/groups/{groupId}/members": s.users, "/users": s.users, "/users/{uid}": s.users} {
			s.route("directory", "GET", p+path, fn)
		}
		s.route("directory", "POST", p+"/users/batch", s.users)
		for _, path := range []string{"/analytics/stats", "/analytics/user-messages", "/analytics/keyword-stats"} {
			s.route("messages", "GET", p+path, s.analytics)
		}
		for _, path := range []string{"/messages", "/messages/window", "/messages/context", "/messages/jump", "/messages/timeline"} {
			s.route("messages", "GET", p+path, s.messages)
		}
		s.route("messages", "GET", p+"/accounts/{accountId}/groups/{groupId}/special-follows/unread", s.groupUnreadSpecialFollows)
		s.route("messages", "GET", p+"/special-follows/unread-summary", s.specialFollowUnreadSummary)
		for _, path := range []string{"/messages/batch", "/assets/batch"} {
			s.route("messages", "POST", p+path, s.batch)
		}
	}
	s.route("unread", "GET", "/api/v1/accounts/{accountId}/groups/{groupId}/unread-messages", s.unreadMessages)
	s.route("messages", "GET", "/api/v1/messages/part", s.part)
	for _, suffix := range []string{"", "/active", "/{id}"} {
		s.route("history", "GET", "/api/v1/history-jobs"+suffix, s.history)
	}
	s.route("history", "GET", "/api/ui/history/jobs/active", s.history)
	s.route("history", "GET", "/api/ui/history/jobs/{id}", s.history)
	s.route("history", "GET", "/api/v1/accounts/{accountId}/groups/{groupId}/collection-status", s.groupCollectionStatus)
	s.registerManagement()
	s.registerCollectionWrites()
	s.registerChatWrites()
	s.registerDirectMessages()
	s.registerWebIMExtras()
	s.registerNotificationWrites()
	s.registerNotificationAdmin()
	s.registerMessageManagement()
	s.registerReadPost()
	if s.groups["account-management"] {
		s.browserLogins = newBrowserLoginManager(s)
		s.mux.HandleFunc("GET /ws/onboarding/{id}", s.onboardingBrowserWS)
	}
	if s.groups["exports"] || s.groups["semantic-search"] || s.groups["ai"] {
		s.workerRPC = newWorkerRPCClient(cfg.AnalysisSocket)
		if gclient := newAnalysisGRPCClient(cfg.AnalysisSocket); gclient != nil {
			s.analysisRPC = gclient
		}
	}
	if s.groups["exports"] {
		s.exports, err = newExportJobManager(s, "data/exports")
		if err != nil {
			s.Close()
			return nil, err
		}
		s.exportDirectory = s.exports.dir
		s.registerExports()
	}
	if s.groups["semantic-search"] {
		s.semantic = newSemanticService(s)
		s.registerSemanticSearch()
	}
	if s.groups["ai"] {
		s.registerLLMSettings()
		s.registerAI()
		s.aiScheduler = newAISummaryScheduler(s)
	}
	if s.groups["media"] {
		if shadow {
			s.Close()
			return nil, errors.New("shadow mode cannot fetch media")
		}
		s.media = newMediaProxy()
		if err := s.media.configureCache(cfg); err != nil {
			s.Close()
			return nil, err
		}
		s.route("media", "GET", "/api/ui/assets/proxy", s.proxyMedia)
		s.route("media", "GET", "/api/ui/assets/video", s.resolveVideo)
		s.route("media", "GET", "/api/v1/messages/image", s.messageImage)
		s.route("media", "GET", "/api/ui/emojis/manifest", s.emojiManifest)
		s.route("media", "GET", "/api/ui/emojis/{filename}", s.emoji)
	}
	if s.registrationError != nil {
		s.Close()
		return nil, s.registrationError
	}
	if s.groups["identity"] || s.groups["ai"] {
		s.limiter, err = newAuthLimiter(cfg)
		if err != nil {
			s.Close()
			return nil, err
		}
		if s.groups["identity"] {
			s.startSessionPruning()
		}
	}
	if s.aiScheduler != nil && !shadow {
		s.aiScheduler.start()
	}
	if s.groups["read-state"] || s.groups["history-control"] || s.groups["realtime"] {
		if err := s.startEvents(); err != nil {
			s.Close()
			return nil, err
		}
	}
	if s.groups["realtime"] {
		if shadow {
			s.Close()
			return nil, errors.New("shadow mode cannot own realtime connections")
		}
		if err := s.startRealtime(); err != nil {
			s.Close()
			return nil, err
		}
	}
	if s.media != nil {
		if err := s.media.joinGeneration(cfg); err != nil {
			s.Close()
			return nil, err
		}
		s.media.startPruning(s.orm)
	}
	if s.orm != nil && !shadow {
		s.auditor = newTokenAuditBuffer(s.orm)
	}
	return s, nil
}

func ensureORMTable(db *gorm.DB, model any) error {
	var probe []int
	err := db.Model(model).Select("1").Limit(1).Find(&probe).Error
	if err == nil {
		return nil
	}
	var pqErr *pq.Error
	if errors.As(err, &pqErr) && pqErr.Code == "42P01" {
		return db.Migrator().CreateTable(model)
	}
	return err
}

func (s *Server) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	if s.draining.Load() {
		w.Header().Set("Connection", "close")
		w.Header().Set("Retry-After", "1")
		send(w, 503, object{"code": "SERVER_DRAINING", "error": "Server is shutting down"})
		return
	}
	// Configured vector search belongs to the legacy semantic service until its
	// RPC migration. Lexical reads always run in the selected native group.
	if !s.groups["semantic-search"] && s.cfg.ViewerSemanticEnabled && s.fallback != nil && (r.Method == "GET" || r.Method == "HEAD") && (r.URL.Path == "/api/ui/messages" || r.URL.Path == "/api/v1/messages") {
		q := viewerQuery(r.URL)
		mode := q.Get("searchMode")
		if mode == "semantic" || mode == "hybrid" {
			if requiresVectorService(q) {
				s.fallback.ServeHTTP(w, r)
				return
			}
		}
	}
	// Use only actual matches. Go's ServeMux may otherwise redirect a write or
	// unselected route before the legacy application can authenticate it.
	if _, pattern := s.mux.Handler(r); pattern != "" {
		s.mux.ServeHTTP(w, r)
		return
	}
	get := r.Method == "GET" || r.Method == "HEAD"
	path := r.URL.Path
	if get && s.groups["docs"] && (path == "/api/docs" || strings.HasPrefix(path, "/api/docs/")) {
		s.serveDocs(w, r)
		return
	}
	if get && s.groups["static"] && !strings.HasPrefix(path, "/api/") && !strings.HasPrefix(path, "/auth/") && path != "/ws" && !strings.HasPrefix(path, "/ws/") && !strings.HasPrefix(path, "/health/") {
		s.static(w, r)
		return
	}
	if s.groups["identity"] && s.oidc == nil && (path == "/auth/lazycat/login" || path == "/auth/lazycat/callback") {
		fileMissing(w, true)
		return
	}
	if s.fallback != nil {
		s.fallback.ServeHTTP(w, r)
		return
	}
	send(w, 404, object{"error": "Not found"})
}

// Fence admission before closing WS peers, which may be slow consumers.
func (s *Server) StopAdmission() { s.draining.Store(true) }

var routePathReplacer = strings.NewReplacer("{", ":", "}", "")

func (s *Server) route(group, method, path string, fn endpoint) {
	if !s.groups[group] {
		return
	}
	schemaPath := strings.Replace(path, "/api/ui/", "/api/v1/", 1)
	if group == "history" || group == "history-control" || group == "media" || group == "ai" || group == "exports" || group == "semantic-search" {
		schemaPath = path
	}
	schemaPath = routePathReplacer.Replace(schemaPath)
	c, ok := s.schemas[method+" "+schemaPath]
	if !ok {
		s.registrationError = fmt.Errorf("missing viewer schema for %s %s", method, schemaPath)
		return
	}
	s.mux.HandleFunc(method+" "+path, func(w http.ResponseWriter, r *http.Request) {
		start := time.Now()
		req := &request{Request: r, routeMethod: method, q: viewerQuery(r.URL), w: w}
		id, err := s.authorize(req)
		if err == nil && group == "chat-write" {
			select {
			case s.chatSlots <- struct{}{}:
				defer func() { <-s.chatSlots }()
			default:
				err = apiError{503, "SEND_BUSY", "Message sender is busy"}
			}
		}
		var result any
		if err == nil {
			err = c.validate(req)
		}
		if err == nil {
			result, err = fn(req)
		}
		status := req.status
		if status == 0 {
			status = 200
		}
		code := ""
		if err != nil {
			var ae apiError
			if !errors.As(err, &ae) {
				if r.Context().Err() != nil && (errors.Is(err, context.Canceled) || errors.Is(r.Context().Err(), context.Canceled)) {
					ae = apiError{499, "REQUEST_CANCELED", "Request canceled"}
				} else {
					log.Printf("viewer %s failed: %T", path, err)
					ae = apiError{500, "INTERNAL_ERROR", "Internal server error"}
					if r.Method == "GET" && (path == "/api/ui/messages" || path == "/api/v1/messages") && databaseUnavailable(err) {
						ae = apiError{503, "DATABASE_UNAVAILABLE", "Message search is temporarily unavailable"}
						w.Header().Set("Retry-After", "1")
					}
				}
			}
			status, code = ae.status, ae.code
			result = object{"error": ae.message}
			if code != "" {
				result.(object)["code"] = code
			}
		}
		if id != 0 && !s.shadow {
			s.audit(req, id, routePathReplacer.Replace(path), c.OperationID, status, code, time.Since(start))
		}
		if status == 204 || status == 302 {
			w.WriteHeader(status)
			return
		}
		if raw, ok := result.(mediaReply); ok {
			for name, value := range raw.headers {
				w.Header().Set(name, value)
			}
			w.Header().Set("Content-Length", strconv.Itoa(len(raw.body)))
			w.WriteHeader(raw.status)
			if r.Method != "HEAD" {
				_, _ = w.Write(raw.body)
			}
			return
		}
		if raw, ok := result.(fileReply); ok {
			if raw.cleanup {
				defer os.Remove(raw.path)
			}
			f, err := os.Open(raw.path)
			if err != nil {
				send(w, 404, object{"code": "EXPORT_NOT_FOUND", "error": "Export file is unavailable"})
				return
			}
			defer f.Close()
			for name, value := range raw.headers {
				w.Header().Set(name, value)
			}
			if raw.status == 0 || raw.status == 200 {
				http.ServeContent(w, r, "", raw.modTime, f)
				return
			}
			w.Header().Set("Content-Length", strconv.FormatInt(raw.size, 10))
			w.WriteHeader(raw.status)
			if r.Method != "HEAD" {
				_, _ = io.Copy(w, f)
			}
			return
		}
		send(w, status, result)
	})
}

func jsonBytes(v any) []byte {
	var b bytes.Buffer
	e := json.NewEncoder(&b)
	e.SetEscapeHTML(false)
	if err := e.Encode(v); err != nil {
		panic(err)
	}
	data := bytes.TrimSuffix(b.Bytes(), []byte("\n"))
	// JSON.stringify leaves these two line separators in UTF-8, including
	// inside the serialized filter key of a message-page cursor.
	if !bytes.Contains(data, []byte("\\u202")) {
		return data
	}
	var out bytes.Buffer
	for i := 0; i < len(data); i++ {
		if data[i] == '\\' && i+1 < len(data) {
			if i+6 <= len(data) {
				switch string(data[i : i+6]) {
				case "\\u2028":
					out.WriteRune('\u2028')
					i += 5
					continue
				case "\\u2029":
					out.WriteRune('\u2029')
					i += 5
					continue
				}
			}
			out.Write(data[i : i+2])
			i++
			continue
		}
		out.WriteByte(data[i])
	}
	return out.Bytes()
}

func send(w http.ResponseWriter, status int, v any) {
	data := jsonBytes(v)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.Header().Set("Content-Length", strconv.Itoa(len(data)))
	w.WriteHeader(status)
	_, _ = w.Write(data)
}

func txt(v any) string { s, _ := v.(string); return s }
func opt(v string) any {
	if v == "" {
		return nil
	}
	return v
}

func (r *request) num(key string, fallback int) int {
	if !r.q.Has(key) {
		return fallback
	}
	v, _ := strconv.Atoi(r.q.Get(key))
	return v
}

func databaseUnavailable(err error) bool {
	var ne net.Error
	if errors.As(err, &ne) {
		return true
	}
	var pe *pq.Error
	if errors.As(err, &pe) {
		return pe.Code.Class() == "08" || pe.Code == "57P01" || pe.Code == "57P02" || pe.Code == "57P03"
	}
	return false
}
