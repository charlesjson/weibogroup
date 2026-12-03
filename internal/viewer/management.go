package viewer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"github.com/lib/pq"
	"net/http"
	"strings"
)

const epoch = "extract(epoch from now())::int"
const bootstrap = "legacy-owner"

func (s *Server) registerManagement() {
	if s.groups["identity"] {
		var err error
		s.oidc, err = newIssuer(s.cfg.PublicBaseURL)
		if err != nil {
			s.registrationError = err
			return
		}
		if s.oidc != nil {
			s.route("identity", "GET", "/auth/lazycat/login", s.oidcStart)
			s.route("identity", "GET", "/auth/lazycat/callback", s.oidcCallback)
		}
		for _, op := range []string{"GET status", "POST register", "POST login", "GET me", "POST logout", "POST change-password"} {
			method, path, _ := strings.Cut(op, " ")
			s.route("identity", method, "/api/auth/"+path, s.identity)
		}
		for _, op := range []string{"POST api-tokens", "GET api-tokens", "GET api-tokens/{id}/audit", "POST api-tokens/{id}/revoke", "DELETE api-tokens/{id}"} {
			method, path, _ := strings.Cut(op, " ")
			s.route("identity", method, "/api/admin/"+path, s.tokens)
		}
		for _, op := range []string{"GET security-audit", "GET application-users", "POST application-users", "PATCH application-users/{userId}", "POST application-users/{userId}/reset-password", "POST application-users/{userId}/revoke-sessions"} {
			method, path, _ := strings.Cut(op, " ")
			s.route("identity", method, "/api/admin/"+path, s.manageUsers)
		}
	}
	if s.groups["account-management"] {
		for _, op := range []string{"GET accounts", "POST accounts", "PATCH accounts/{accountId}", "POST accounts/{accountId}/archive", "POST accounts/{accountId}/restore", "DELETE accounts/{accountId}", "PATCH accounts/{accountId}/groups/{groupId}", "PATCH accounts/{accountId}/groups/order", "PATCH accounts/order"} {
			m, p, _ := strings.Cut(op, " ")
			s.route("account-management", m, "/api/admin/"+p, s.manageAccounts)
		}
		for _, op := range []string{"POST onboarding", "GET onboarding/{id}", "POST onboarding/{id}/code", "POST onboarding/{id}/cancel", "POST onboarding/{id}/resend-code", "POST onboarding/{id}/verification-action"} {
			m, p, _ := strings.Cut(op, " ")
			s.route("account-management", m, "/api/admin/"+p, s.onboarding)
		}
		s.route("account-management", "POST", "/api/admin/refetch-fid-meta", s.repairFIDs)
		s.route("account-management", "GET", "/api/admin/crawler/status", s.queueStatus)
		s.route("account-management", "GET", "/api/v1/collection/status", s.queueStatus)
	}
}
func (s *Server) Close() {
	if s.limiter != nil {
		s.limiter.close()
	}
}
func transaction(ctx context.Context, db *sql.DB, fn func(*sql.Tx) error) error {
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if err = fn(tx); err != nil {
		return err
	}
	return tx.Commit()
}

type queryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func row(ctx context.Context, q queryer, statement string, args ...any) (object, error) {
	var data []byte
	err := q.QueryRowContext(ctx, "select row_to_json(result) from ("+statement+") result", args...).Scan(&data)
	if err != nil {
		return nil, err
	}
	var v object
	err = json.Unmarshal(data, &v)
	return v, err
}
func constraint(err error, name string) bool {
	var pg *pq.Error
	return errors.As(err, &pg) && pg.Code == "23505" && (name == "" || pg.Constraint == name)
}
func (s *Server) secure(r *http.Request) bool {
	_, trusted := s.ingress.client(r)
	return r.TLS != nil || trusted && strings.TrimSpace(strings.Split(r.Header.Get("X-Forwarded-Proto"), ",")[0]) == "https"
}
