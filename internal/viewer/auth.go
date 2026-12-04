package viewer

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"log"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"weibogroup/internal/jsvalue"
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
	err := s.db.QueryRowContext(r.Context(), `select u.id from user_sessions s join app_users u on u.id=s.user_id
 where s.token_hash=$1 and s.revoked_at is null and s.expires_at>$2 and u.status='active'`, hash, now).Scan(&owner)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err == nil && !s.shadow {
		_, err = s.db.ExecContext(r.Context(), `update user_sessions set last_seen_at=$2 where token_hash=$1 and last_seen_at<$2::int-60`, hash, now)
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
	var id int
	var revoked, expired, read bool
	scope := "api:read"
	if r.Method != "GET" && r.Method != "HEAD" && r.URL.Path != "/api/v1/users/batch" && r.URL.Path != "/api/v1/messages/batch" && r.URL.Path != "/api/v1/assets/batch" {
		scope = "api:write"
	}
	err := s.db.QueryRowContext(r.Context(), `select t.id,u.id,t.revoked_at is not null,coalesce(t.expires_at<=$2,false),t.scopes ? $3
 from api_tokens t join app_users u on t.owner_user_id=u.id where u.status='active' and t.token_hash=$1`, digest(token), time.Now().Unix(), scope).Scan(&id, &r.owner, &revoked, &expired, &read)
	if errors.Is(err, sql.ErrNoRows) {
		return 0, unknown
	}
	if err != nil {
		return 0, err
	}
	switch {
	case revoked:
		return id, apiError{401, "API_TOKEN_REVOKED", "The API token has been revoked"}
	case expired:
		return id, apiError{401, "API_TOKEN_EXPIRED", "The API token has expired"}
	case !read:
		return id, apiError{403, "API_TOKEN_SCOPE_REQUIRED", "The API token requires the " + scope + " scope"}
	}
	return id, nil
}

func (s *Server) audit(r *request, id int, route, operation string, status int, code string, d time.Duration) {
	field := func(k string) any {
		v := r.PathValue(k)
		if v == "" {
			v = r.q.Get(k)
		}
		if strings.IndexFunc(v, func(c rune) bool { return c < 32 || c == 127 }) >= 0 {
			return nil
		}
		return opt(v)
	}
	_, err := s.db.ExecContext(r.Context(), `with audit as (insert into api_token_audit_logs(token_id,request_id,method,route,operation_id,account_id,group_id,status_code,duration_ms,error_code,created_at)
 values($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,extract(epoch from now())::int) returning token_id)
 update api_tokens set request_count=request_count+1,error_count=error_count+($8::int>=400)::int,total_duration_ms=total_duration_ms+$9,last_status_code=$8,last_used_at=extract(epoch from now())::int where id in(select token_id from audit)`, id, uuid.NewString(), r.Method, route, opt(operation), field("accountId"), field("groupId"), status, d.Round(time.Millisecond).Milliseconds(), opt(code))
	if err != nil {
		log.Printf("token audit failed: %T", err)
	}
}
