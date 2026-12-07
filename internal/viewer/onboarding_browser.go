package viewer

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net/http"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/gorilla/websocket"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/browserlogin"
	"weibogroup/internal/models"
	"weibogroup/internal/weiboclient"
)

const (
	browserLoginTimeout    = 240 * time.Second
	browserLoginMaxGlobal  = 2
	browserLoginPollPeriod = 2 * time.Second
)

var (
	errBrowserManagerStopping = errors.New("server is shutting down")
	errBrowserManagerBusy     = errors.New("too many active browser login sessions")
)

type browserOnboardingCodeError string

func (e browserOnboardingCodeError) Error() string { return string(e) }

type activeBrowserLogin struct {
	id     int64
	owner  string
	cancel context.CancelFunc
	done   chan struct{}
}

type browserLoginManager struct {
	s         *Server
	mu        sync.Mutex
	stopping  bool
	sessions  map[int64]*activeBrowserLogin
	byOwner   map[string]*activeBrowserLogin
	wg        sync.WaitGroup
	maxGlobal int
}

func newBrowserLoginManager(s *Server) *browserLoginManager {
	return &browserLoginManager{
		s:         s,
		sessions:  make(map[int64]*activeBrowserLogin),
		byOwner:   make(map[string]*activeBrowserLogin),
		maxGlobal: browserLoginMaxGlobal,
	}
}

func (m *browserLoginManager) acquire(id int64, owner string, cancel context.CancelFunc) (*activeBrowserLogin, error) {
	m.mu.Lock()
	if m.stopping {
		m.mu.Unlock()
		return nil, errBrowserManagerStopping
	}
	prev := m.byOwner[owner]
	m.mu.Unlock()

	if prev != nil {
		prev.cancel()
		timer := time.NewTimer(3 * time.Second)
		select {
		case <-prev.done:
			timer.Stop()
		case <-timer.C:
		}
	}

	m.mu.Lock()
	defer m.mu.Unlock()
	if m.stopping {
		return nil, errBrowserManagerStopping
	}
	if len(m.sessions) >= m.maxGlobal {
		return nil, errBrowserManagerBusy
	}
	entry := &activeBrowserLogin{
		id:     id,
		owner:  owner,
		cancel: cancel,
		done:   make(chan struct{}),
	}
	m.sessions[id] = entry
	m.byOwner[owner] = entry
	m.wg.Add(1)
	return entry, nil
}

func (m *browserLoginManager) release(entry *activeBrowserLogin) {
	if entry == nil {
		return
	}
	m.mu.Lock()
	if cur := m.sessions[entry.id]; cur == entry {
		delete(m.sessions, entry.id)
	}
	if cur := m.byOwner[entry.owner]; cur == entry {
		delete(m.byOwner, entry.owner)
	}
	m.mu.Unlock()
	close(entry.done)
	m.wg.Done()
}

func (m *browserLoginManager) CancelOwner(owner string) {
	m.mu.Lock()
	entry := m.byOwner[owner]
	m.mu.Unlock()
	if entry != nil {
		entry.cancel()
	}
}

func (m *browserLoginManager) CancelSession(id int64) {
	m.mu.Lock()
	entry := m.sessions[id]
	m.mu.Unlock()
	if entry != nil {
		entry.cancel()
	}
}

func (m *browserLoginManager) Close() {
	m.mu.Lock()
	m.stopping = true
	entries := make([]*activeBrowserLogin, 0, len(m.sessions))
	for _, e := range m.sessions {
		entries = append(entries, e)
	}
	m.mu.Unlock()
	for _, e := range entries {
		e.cancel()
	}
	m.wg.Wait()
}

func (s *Server) onboardingBrowserWS(w http.ResponseWriter, r *http.Request) {
	req := &request{Request: r, routeMethod: "GET", q: viewerQuery(r.URL), w: w}
	id, err := s.authorize(req)
	if err == nil && (id != 0 || !s.websocketOrigin(r)) {
		err = apiError{403, "WEBSOCKET_ORIGIN_REJECTED", "WebSocket origin is not allowed"}
	}
	if err != nil {
		ae := apiError{500, "INTERNAL_ERROR", "Internal server error"}
		errors.As(err, &ae)
		send(w, ae.status, object{"code": ae.code, "error": ae.message})
		return
	}

	sessionID, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil || sessionID <= 0 {
		send(w, 400, object{"code": "INVALID_REQUEST", "error": "invalid onboarding session id"})
		return
	}

	var sess models.AccountOnboardingSession
	err = s.gdb(r.Context()).
		Select("mode, status, label, target_account_id, target_uid").
		Where("id = ? AND owner_user_id = ?", sessionID, req.owner).
		Take(&sess).Error
	if isNotFound(err) {
		send(w, 404, object{"error": "session not found"})
		return
	}
	if err != nil {
		send(w, 500, object{"code": "INTERNAL_ERROR", "error": "Internal server error"})
		return
	}
	mode, status := sess.Mode, sess.Status
	strOrEmpty := func(p *string) string {
		if p == nil {
			return ""
		}
		return *p
	}
	if mode != "sms" || (status != "pending" && status != "launching") {
		send(w, 409, object{"code": "INVALID_STATE", "error": "onboarding session is not ready for browser login"})
		return
	}
	if s.browserLogins == nil {
		send(w, 503, object{"code": "BROWSER_UNAVAILABLE", "error": "browser login manager is unavailable"})
		return
	}

	sessCtx, cancel := context.WithTimeout(context.Background(), browserLoginTimeout)
	entry, err := s.browserLogins.acquire(sessionID, req.owner, cancel)
	if err != nil {
		cancel()
		code, msg := "BROWSER_BUSY", err.Error()
		if errors.Is(err, errBrowserManagerStopping) {
			code = "SERVER_DRAINING"
		}
		send(w, 503, object{"code": code, "error": msg})
		return
	}

	upgrade := websocket.Upgrader{
		CheckOrigin:      func(*http.Request) bool { return true },
		HandshakeTimeout: 10 * time.Second,
	}
	ws, err := upgrade.Upgrade(w, r, nil)
	if err != nil {
		cancel()
		s.browserLogins.release(entry)
		return
	}

	go s.runBrowserOnboardingSession(sessCtx, cancel, entry, ws, req.owner, sess.Label, strOrEmpty(sess.TargetAccountID), strOrEmpty(sess.TargetUID))
}

func enqueueFrame(frames chan browserlogin.Frame, f browserlogin.Frame) {
	select {
	case frames <- f:
	default:
		select {
		case <-frames:
		default:
		}
		select {
		case frames <- f:
		default:
		}
	}
}

func startBrowserWSWriter(
	ctx context.Context,
	cancel context.CancelFunc,
	ws *websocket.Conn,
	frames <-chan browserlogin.Frame,
	events <-chan object,
) <-chan struct{} {
	done := make(chan struct{})
	go func() {
		defer close(done)
		ticker := time.NewTicker(25 * time.Second)
		defer ticker.Stop()

		writeMsg := func(msg any) bool {
			_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
			return ws.WriteJSON(msg) == nil
		}

		for {
			select {
			case <-ctx.Done():
				_ = ws.WriteControl(
					websocket.CloseMessage,
					websocket.FormatCloseMessage(websocket.CloseNormalClosure, ""),
					time.Now().Add(time.Second),
				)
				return
			case evt := <-events:
				if !writeMsg(evt) {
					cancel()
					return
				}
			case f := <-frames:
				if !writeMsg(object{
					"type":   "frame",
					"data":   f.Data,
					"width":  f.Width,
					"height": f.Height,
				}) {
					cancel()
					return
				}
			case <-ticker.C:
				_ = ws.SetWriteDeadline(time.Now().Add(10 * time.Second))
				if err := ws.WriteMessage(websocket.PingMessage, nil); err != nil {
					cancel()
					return
				}
			}
		}
	}()
	return done
}

func startBrowserWSReader(
	ctx context.Context,
	cancel context.CancelFunc,
	ws *websocket.Conn,
	cdp *browserlogin.CDPClient,
	sessionID int64,
) {
	go func() {
		defer cancel()
		ws.SetReadLimit(64 << 10)
		_ = ws.SetReadDeadline(time.Now().Add(70 * time.Second))
		ws.SetPongHandler(func(string) error {
			_ = ws.SetReadDeadline(time.Now().Add(70 * time.Second))
			return nil
		})
		for {
			_, raw, err := ws.ReadMessage()
			if err != nil {
				return
			}
			_ = ws.SetReadDeadline(time.Now().Add(70 * time.Second))
			if err := handleBrowserClientInput(ctx, cdp, raw); err != nil && ctx.Err() == nil {
				log.Printf("viewer browser onboarding %d input error: %v", sessionID, err)
			}
		}
	}()
}

func (s *Server) updateBrowserOnboardingStatus(ctx context.Context, sessionID int64, owner, status, errCode string) {
	now := time.Now().Unix()
	q := s.gdb(ctx).Model(&models.AccountOnboardingSession{}).Where("id = ? AND owner_user_id = ?", sessionID, owner)
	switch status {
	case "launching":
		_ = q.Where("status IN ?", qrActiveStatuses).Updates(map[string]any{"status": "launching", "claimed_at": now, "updated_at": now}).Error
	case "failed":
		_ = q.Updates(map[string]any{"status": "failed", "error": errCode, "updated_at": now}).Error
	case "canceled":
		_ = q.Where("status IN ?", qrActiveStatuses).Updates(map[string]any{"status": "canceled", "updated_at": now}).Error
	default:
		_ = q.Where("status IN ?", qrActiveStatuses).Updates(map[string]any{"status": status, "updated_at": now}).Error
	}
}

func (s *Server) runBrowserOnboardingSession(
	ctx context.Context,
	cancel context.CancelFunc,
	entry *activeBrowserLogin,
	ws *websocket.Conn,
	owner, label, targetAccountID, targetUID string,
) {
	defer s.browserLogins.release(entry)
	defer cancel()
	defer ws.Close()

	var terminalRecorded bool
	defer func() {
		if !terminalRecorded {
			cleanCtx, cleanCancel := context.WithTimeout(context.Background(), 3*time.Second)
			defer cleanCancel()
			s.updateBrowserOnboardingStatus(cleanCtx, entry.id, owner, "canceled", "")
		}
	}()

	frames := make(chan browserlogin.Frame, 2)
	events := make(chan object, 8)
	writerDone := startBrowserWSWriter(ctx, cancel, ws, frames, events)
	defer func() {
		cancel()
		<-writerDone
	}()

	sendEvent := func(evt object) {
		select {
		case events <- evt:
		default:
		}
	}

	s.updateBrowserOnboardingStatus(ctx, entry.id, owner, "launching", "")
	sendEvent(object{"type": "status", "status": "launching"})

	launchCtx, launchCancel := context.WithTimeout(ctx, 25*time.Second)
	bsess, err := browserlogin.Launch(launchCtx, browserlogin.LaunchOptions{
		Width:    browserlogin.DefaultWidth,
		Height:   browserlogin.DefaultHeight,
		StartURL: browserlogin.DefaultSignInURL,
		OnFrame:  func(f browserlogin.Frame) { enqueueFrame(frames, f) },
	})
	launchCancel()
	if err != nil {
		log.Printf("viewer browser onboarding %d launch failed: %v", entry.id, err)
		failCtx, failCancel := context.WithTimeout(context.Background(), 3*time.Second)
		s.updateBrowserOnboardingStatus(failCtx, entry.id, owner, "failed", "BROWSER_LAUNCH_FAILED")
		failCancel()
		terminalRecorded = true
		sendEvent(object{"type": "status", "status": "failed", "error": "BROWSER_LAUNCH_FAILED"})
		time.Sleep(150 * time.Millisecond)
		return
	}
	defer bsess.Close()

	s.updateBrowserOnboardingStatus(ctx, entry.id, owner, "awaiting_code", "")
	sendEvent(object{
		"type":   "status",
		"status": "awaiting_code",
		"width":  browserlogin.DefaultWidth,
		"height": browserlogin.DefaultHeight,
	})

	startBrowserWSReader(ctx, cancel, ws, bsess.CDP(), entry.id)
	terminalRecorded = s.pollBrowserAuth(ctx, entry, owner, label, targetAccountID, targetUID, bsess.CDP(), sendEvent)
}

func (s *Server) pollBrowserAuth(
	ctx context.Context,
	entry *activeBrowserLogin,
	owner, label, targetAccountID, targetUID string,
	cdp *browserlogin.CDPClient,
	sendEvent func(object),
) bool {
	ticker := time.NewTicker(browserLoginPollPeriod)
	defer ticker.Stop()

	for {
		select {
		case <-ctx.Done():
			return false
		case <-ticker.C:
		}

		var dbStatus string
		err := s.gdb(ctx).Model(&models.AccountOnboardingSession{}).
			Where("id = ? AND owner_user_id = ?", entry.id, owner).
			Select("status").
			Take(&dbStatus).Error
		if err != nil {
			continue
		}
		if dbStatus == "canceled" || dbStatus == "expired" || dbStatus == "failed" || dbStatus == "success" {
			sendEvent(object{"type": "status", "status": dbStatus})
			time.Sleep(150 * time.Millisecond)
			return true
		}

		pollCtx, pollCancel := context.WithTimeout(ctx, 12*time.Second)
		cookies, err := cdp.GetWeiboCookies(pollCtx)
		if err != nil || !hasWeiboSUBCookie(cookies) {
			pollCancel()
			continue
		}

		wsess := weiboclient.NewSession(nil, cookies)
		// Pass empty expected UID so Verify returns the actual UID and mismatch errors report UID_MISMATCH.
		primary, err := wsess.Verify(pollCtx, "")
		if err != nil {
			pollCancel()
			continue
		}

		savedAccountID, cerr := s.completeVerifiedBrowserOnboarding(
			pollCtx, entry.id, owner, label, targetAccountID, targetUID, primary, wsess,
		)
		pollCancel()
		if cerr != nil {
			var codeErr browserOnboardingCodeError
			if errors.As(cerr, &codeErr) {
				code := string(codeErr)
				failCtx, failCancel := context.WithTimeout(context.Background(), 3*time.Second)
				s.updateBrowserOnboardingStatus(failCtx, entry.id, owner, "failed", code)
				failCancel()
				sendEvent(object{"type": "status", "status": "failed", "error": code})
				time.Sleep(200 * time.Millisecond)
				return true
			}
			log.Printf("viewer browser onboarding %d commit error: %v", entry.id, cerr)
			continue
		}

		sendEvent(object{"type": "status", "status": "success", "accountId": savedAccountID})
		time.Sleep(250 * time.Millisecond)
		return true
	}
}

func handleBrowserClientInput(ctx context.Context, cdp *browserlogin.CDPClient, raw []byte) error {
	if cdp == nil {
		return nil
	}
	var base struct {
		Type       string  `json:"type"`
		Action     string  `json:"action"`
		X          float64 `json:"x"`
		Y          float64 `json:"y"`
		Button     string  `json:"button"`
		ClickCount int     `json:"clickCount"`
		DeltaX     float64 `json:"deltaX"`
		DeltaY     float64 `json:"deltaY"`
		Key        string  `json:"key"`
		Code       string  `json:"code"`
		KeyCode    int     `json:"keyCode"`
		Modifiers  int     `json:"modifiers"`
		Text       string  `json:"text"`
		Target     string  `json:"target"`
	}
	if err := json.Unmarshal(raw, &base); err != nil {
		return err
	}

	actCtx, cancel := context.WithTimeout(ctx, 4*time.Second)
	defer cancel()

	switch base.Type {
	case "mouse":
		return cdp.DispatchMouse(actCtx, browserlogin.MouseInput{
			Action:     base.Action,
			X:          base.X,
			Y:          base.Y,
			Button:     base.Button,
			ClickCount: base.ClickCount,
		})
	case "wheel":
		return cdp.DispatchWheel(actCtx, browserlogin.WheelInput{
			X:      base.X,
			Y:      base.Y,
			DeltaX: base.DeltaX,
			DeltaY: base.DeltaY,
		})
	case "key":
		return cdp.DispatchKey(actCtx, browserlogin.KeyInput{
			Action:    base.Action,
			Key:       base.Key,
			Code:      base.Code,
			KeyCode:   base.KeyCode,
			Modifiers: base.Modifiers,
			Text:      base.Text,
		})
	case "text":
		return cdp.InsertText(actCtx, base.Text)
	case "reload":
		return cdp.Reload(actCtx)
	case "navigate":
		if base.Target == "signin" {
			return cdp.Navigate(actCtx, browserlogin.DefaultSignInURL)
		}
		return nil
	default:
		return nil
	}
}

func hasWeiboSUBCookie(cookies []weiboclient.StoredCookie) bool {
	for _, c := range cookies {
		if c.Name != "SUB" || strings.TrimSpace(c.Value) == "" {
			continue
		}
		dom := strings.TrimPrefix(strings.ToLower(c.Domain), ".")
		if dom == "weibo.com" || strings.HasSuffix(dom, ".weibo.com") {
			return true
		}
	}
	return false
}

func (s *Server) completeVerifiedBrowserOnboarding(
	ctx context.Context,
	sessionID int64,
	ownerUserID, fallbackLabel, targetAccountID, targetUID string,
	primary any,
	wsess *weiboclient.Session,
) (string, error) {
	pMap := weiboclient.Object(primary)
	prof := weiboclient.Object(pMap["profile"])
	uid := weiboclient.AsID(prof["id"])
	if !weiboclient.DecimalID.MatchString(uid) {
		return "", browserOnboardingCodeError("UID_MISMATCH")
	}
	if targetAccountID != "" && targetUID != uid {
		return "", browserOnboardingCodeError("UID_MISMATCH")
	}

	screenName := firstNonEmptyStr(txt(prof["screen_name"]), txt(prof["name"]))
	avatarURL := firstNonEmptyStr(txt(prof["avatar_large"]), txt(prof["profile_image_url"]), txt(prof["profileImageUrl"]))
	label := firstNonEmptyStr(fallbackLabel, screenName, uid)
	profilesRoot := strings.TrimSpace(s.cfg.ProfilesRootDir)
	if profilesRoot == "" {
		profilesRoot = "profiles"
	}
	profDir := filepath.Join(profilesRoot, uid)

	_, storedCookies := wsess.Jar().Snapshot()
	cookiesBytes, err := json.Marshal(storedCookies)
	if err != nil {
		return "", err
	}
	cookiesJSON := string(cookiesBytes)
	if cookiesJSON == "" || cookiesJSON == "[]" {
		return "", browserOnboardingCodeError("BROWSER_LAUNCH_FAILED")
	}
	rawBytes, _ := json.Marshal(primary)

	var outAccountID string
	err = s.txGorm(ctx, func(tx *gorm.DB) error {
		now := time.Now().Unix()
		if err := advisoryXactLock(tx, "weibogroup:onboarding:"+ownerUserID); err != nil {
			return err
		}
		var dbStatus string
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Model(&models.AccountOnboardingSession{}).
			Where("id = ? AND owner_user_id = ?", sessionID, ownerUserID).
			Select("status").
			Take(&dbStatus).Error
		if isNotFound(err) {
			return errors.New("onboarding session missing")
		}
		if err != nil {
			return err
		}
		if dbStatus == "canceled" || dbStatus == "expired" || dbStatus == "failed" || dbStatus == "success" {
			return fmt.Errorf("onboarding session already %s", dbStatus)
		}

		if err := advisoryXactLock(tx, "weibogroup:weibo-uid:"+uid); err != nil {
			return err
		}

		var existAcc models.Account
		hasExist := true
		err = tx.Select("account_id, owner_user_id").
			Where("archived_at IS NULL AND COALESCE(NULLIF(uid, ''), account_id) = ?", uid).
			Limit(1).
			Take(&existAcc).Error
		if isNotFound(err) {
			hasExist = false
		} else if err != nil {
			return err
		}

		accountID := uid
		if targetAccountID != "" {
			if !hasExist || existAcc.AccountID != targetAccountID || existAcc.OwnerUserID != ownerUserID {
				return browserOnboardingCodeError("UID_MISMATCH")
			}
			accountID = existAcc.AccountID
			updates := map[string]any{
				"cookies_json":       cookiesJSON,
				"session_generation": gorm.Expr("session_generation + 1"),
				"session_status":     "active",
				"session_checked_at": now,
				"updated_at":         now,
				"raw_json":           rawBytes,
			}
			if screenName != "" {
				updates["screen_name"] = screenName
			}
			if avatarURL != "" {
				updates["avatar_url"] = avatarURL
			}
			res := tx.Model(&models.Account{}).
				Where("account_id = ? AND owner_user_id = ? AND COALESCE(NULLIF(uid, ''), account_id) = ?", accountID, ownerUserID, uid).
				Updates(updates)
			if res.Error != nil || res.RowsAffected == 0 {
				return browserOnboardingCodeError("UID_MISMATCH")
			}
			var storedProfDir string
			_ = tx.Model(&models.Account{}).Where("account_id = ?", accountID).Select("profile_dir").Take(&storedProfDir).Error
			if storedProfDir != "" {
				profDir = storedProfDir
			}
		} else {
			if hasExist {
				if existAcc.OwnerUserID == ownerUserID {
					return browserOnboardingCodeError("USE_RESCAN")
				}
				return browserOnboardingCodeError("UID_TAKEN")
			}
			leaseOwner := "browser-create:" + strconv.FormatInt(sessionID, 10)
			lease := models.AccountLease{
				AccountID:  uid,
				Owner:      leaseOwner,
				ExpiresAt:  now + 120,
				AcquiredAt: now,
				UpdatedAt:  now,
			}
			leaseRes := tx.Clauses(clause.OnConflict{
				Columns: []clause.Column{{Name: "account_id"}},
				DoUpdates: clause.Assignments(map[string]any{
					"owner":       gorm.Expr("excluded.owner"),
					"expires_at":  gorm.Expr("excluded.expires_at"),
					"acquired_at": gorm.Expr("excluded.acquired_at"),
					"updated_at":  gorm.Expr("excluded.updated_at"),
				}),
				Where: clause.Where{Exprs: []clause.Expression{
					clause.Expr{SQL: "account_leases.expires_at <= ? OR account_leases.owner = excluded.owner", Vars: []any{now}},
				}},
			}).Create(&lease)
			if leaseRes.Error != nil {
				return leaseRes.Error
			}
			if leaseRes.RowsAffected == 0 {
				return browserOnboardingCodeError("ACCOUNT_BUSY")
			}

			newAcc := models.Account{
				AccountID:        uid,
				OwnerUserID:      ownerUserID,
				Label:            optStrPtr(label),
				ProfileDir:       profDir,
				UID:              &uid,
				ScreenName:       optStrPtr(screenName),
				AvatarURL:        optStrPtr(avatarURL),
				Enabled:          1,
				RawJSON:          rawBytes,
				CookiesJSON:      &cookiesJSON,
				SessionStatus:    "active",
				SessionCheckedAt: &now,
				UpdatedAt:        now,
			}
			insRes := tx.Clauses(clause.OnConflict{
				Columns:   []clause.Column{{Name: "account_id"}},
				DoNothing: true,
			}).Create(&newAcc)
			if insRes.Error != nil {
				return insRes.Error
			}
			if insRes.RowsAffected == 0 {
				return browserOnboardingCodeError("UID_TAKEN")
			}
			_ = tx.Where("account_id = ? AND owner = ?", uid, leaseOwner).Delete(&models.AccountLease{}).Error
		}

		res := tx.Model(&models.AccountOnboardingSession{}).
			Where("id = ? AND owner_user_id = ? AND status IN ?", sessionID, ownerUserID, qrActiveStatuses).
			Updates(map[string]any{
				"status":      "success",
				"account_id":  accountID,
				"profile_dir": profDir,
				"error":       nil,
				"updated_at":  now,
			})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return gorm.ErrRecordNotFound
		}
		outAccountID = accountID
		return nil
	})
	if err != nil {
		return "", err
	}
	return outAccountID, nil
}

func optStrPtr(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func firstNonEmptyStr(values ...string) string {
	for _, v := range values {
		if strings.TrimSpace(v) != "" {
			return v
		}
	}
	return ""
}
