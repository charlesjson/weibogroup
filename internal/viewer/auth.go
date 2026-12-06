package viewer

import (
	"crypto/sha256"
	"encoding/hex"
	"log"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
)

func digest(s string) string { b := sha256.Sum256([]byte(s)); return hex.EncodeToString(b[:]) }

func literalCookie(r *http.Request, name string) string {
	for _, part := range strings.Split(strings.Join(r.Header.Values("Cookie"), ";"), ";") {
		k, v, _ := strings.Cut(jsvalue.Trim(part), "=")
		if k == name {
			return v
		}
	}
	return ""
}

func (s *Server) session(r *http.Request) (string, error) {
	token := literalCookie(r, "wg_session")
	if token == "" {
		return "", nil
	}
	var owner string
	hash := digest(token)
	now := time.Now().Unix()
	db := s.gdb(r.Context())
	err := db.Table("user_sessions AS s").
		Joins("JOIN app_users AS u ON u.id = s.user_id").
		Where("s.token_hash = ? AND s.revoked_at IS NULL AND s.expires_at > ? AND u.status = ?", hash, now, "active").
		Select("u.id").
		Take(&owner).Error
	if isNotFound(err) {
		return "", nil
	}
	if err == nil && !s.shadow {
		err = db.Model(&models.UserSession{}).
			Where("token_hash = ? AND last_seen_at < ?", hash, now-60).
			Update("last_seen_at", now).Error
	}
	return owner, err
}

var tokenPattern = regexp.MustCompile(`^wg_ai_[A-Za-z0-9_-]{43}$`)

func (s *Server) authorize(r *request) (int, error) {
	switch r.URL.Path {
	case "/api/auth/status", "/api/auth/login", "/api/auth/register", "/auth/lazycat/login", "/auth/lazycat/callback":
		return 0, nil
	}
	if !strings.HasPrefix(r.URL.Path, "/api/v1/") {
		owner, err := s.session(r.Request)
		if err == nil && owner == "" {
			err = apiError{401, "AUTHENTICATION_REQUIRED", "A valid user session is required"}
		}
		r.owner = owner
		return 0, err
	}
	auth := r.Header.Get("Authorization")
	if _, ok := r.Header["Authorization"]; !ok {
		return 0, apiError{401, "API_TOKEN_REQUIRED", "A Bearer API token is required"}
	}
	token, ok := strings.CutPrefix(auth, "Bearer ")
	if !ok {
		return 0, apiError{401, "INVALID_API_TOKEN", "Authorization must use a Bearer API token"}
	}
	unknown := apiError{401, "INVALID_API_TOKEN", "The API token is invalid"}
	if !tokenPattern.MatchString(token) {
		return 0, unknown
	}
	scope := "api:read"
	if r.Method != "GET" && r.Method != "HEAD" && r.URL.Path != "/api/v1/users/batch" && r.URL.Path != "/api/v1/messages/batch" && r.URL.Path != "/api/v1/assets/batch" && r.URL.Path != "/api/v1/posts/read" {
		scope = "api:write"
	}
	var row struct {
		ID       int    `gorm:"column:id"`
		Owner    string `gorm:"column:owner"`
		Revoked  bool   `gorm:"column:revoked"`
		Expired  bool   `gorm:"column:expired"`
		HasScope bool   `gorm:"column:has_scope"`
	}
	err := s.gdb(r.Context()).
		Table("api_tokens AS t").
		Joins("JOIN app_users AS u ON t.owner_user_id = u.id").
		Where("u.status = ? AND t.token_hash = ?", "active", digest(token)).
		Select("t.id AS id, u.id AS owner, t.revoked_at IS NOT NULL AS revoked, COALESCE(t.expires_at <= ?, false) AS expired, jsonb_exists(t.scopes, ?) AS has_scope", time.Now().Unix(), scope).
		Take(&row).Error
	if isNotFound(err) {
		return 0, unknown
	}
	if err != nil {
		return 0, err
	}
	r.owner = row.Owner
	switch {
	case row.Revoked:
		return row.ID, apiError{401, "API_TOKEN_REVOKED", "The API token has been revoked"}
	case row.Expired:
		return row.ID, apiError{401, "API_TOKEN_EXPIRED", "The API token has expired"}
	case !row.HasScope:
		return row.ID, apiError{403, "API_TOKEN_SCOPE_REQUIRED", "The API token requires the " + scope + " scope"}
	}
	return row.ID, nil
}

func (s *Server) audit(r *request, id int, route, operation string, status int, code string, d time.Duration) {
	field := func(k string) *string {
		v := r.PathValue(k)
		if v == "" {
			v = r.q.Get(k)
		}
		if v == "" || strings.IndexFunc(v, func(c rune) bool { return c < 32 || c == 127 }) >= 0 {
			return nil
		}
		return &v
	}
	var opPtr, errPtr *string
	if operation != "" {
		opPtr = &operation
	}
	if code != "" {
		errPtr = &code
	}
	entry := models.APITokenAuditLog{
		TokenID:     id,
		RequestID:   uuid.NewString(),
		Method:      r.Method,
		Route:       route,
		OperationID: opPtr,
		AccountID:   field("accountId"),
		GroupID:     field("groupId"),
		StatusCode:  status,
		DurationMS:  d.Round(time.Millisecond).Milliseconds(),
		ErrorCode:   errPtr,
		CreatedAt:   time.Now().Unix(),
	}
	if s.auditor != nil {
		if err := s.auditor.record(r.Context(), entry); err != nil {
			log.Printf("token audit failed: %T", err)
		}
		return
	}
	if err := writeAuditBatch(r.Context(), s.orm, []models.APITokenAuditLog{entry}); err != nil {
		log.Printf("token audit failed: %T", err)
	}
}
