package viewer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"net/http"
	"strings"
	"time"

	"github.com/lib/pq"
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
		s.route("identity", "GET", "/api/auth/status", s.identity)
		s.route("identity", "POST", "/api/auth/register", s.identity)
		s.route("identity", "POST", "/api/auth/login", s.identity)
		s.route("identity", "GET", "/api/auth/me", s.identity)
		s.route("identity", "POST", "/api/auth/logout", s.identity)
		s.route("identity", "POST", "/api/auth/change-password", s.identity)
		s.route("identity", "POST", "/api/admin/api-tokens", s.tokens)
		s.route("identity", "GET", "/api/admin/api-tokens", s.tokens)
		s.route("identity", "GET", "/api/admin/api-tokens/{id}/audit", s.tokens)
		s.route("identity", "POST", "/api/admin/api-tokens/{id}/revoke", s.tokens)
		s.route("identity", "DELETE", "/api/admin/api-tokens/{id}", s.tokens)
		s.route("identity", "GET", "/api/admin/security-audit", s.manageUsers)
		s.route("identity", "GET", "/api/admin/application-users", s.manageUsers)
		s.route("identity", "POST", "/api/admin/application-users", s.manageUsers)
		s.route("identity", "PATCH", "/api/admin/application-users/{userId}", s.manageUsers)
		s.route("identity", "POST", "/api/admin/application-users/{userId}/reset-password", s.manageUsers)
		s.route("identity", "POST", "/api/admin/application-users/{userId}/revoke-sessions", s.manageUsers)
	}
	if s.groups["account-management"] {
		s.route("account-management", "GET", "/api/admin/accounts", s.manageAccounts)
		s.route("account-management", "POST", "/api/admin/accounts", s.manageAccounts)
		s.route("account-management", "PATCH", "/api/admin/accounts/{accountId}", s.manageAccounts)
		s.route("account-management", "POST", "/api/admin/accounts/{accountId}/archive", s.manageAccounts)
		s.route("account-management", "POST", "/api/admin/accounts/{accountId}/restore", s.manageAccounts)
		s.route("account-management", "DELETE", "/api/admin/accounts/{accountId}", s.manageAccounts)
		s.route("account-management", "PATCH", "/api/admin/accounts/{accountId}/groups/{groupId}", s.manageAccounts)
		s.route("account-management", "PATCH", "/api/admin/accounts/{accountId}/groups/order", s.manageAccounts)
		s.route("account-management", "PATCH", "/api/admin/accounts/order", s.manageAccounts)
		s.route("account-management", "POST", "/api/admin/onboarding", s.onboarding)
		s.route("account-management", "GET", "/api/admin/onboarding/{id}", s.onboarding)
		s.route("account-management", "POST", "/api/admin/onboarding/{id}/code", s.onboarding)
		s.route("account-management", "POST", "/api/admin/onboarding/{id}/resend-code", s.onboarding)
		s.route("account-management", "POST", "/api/admin/onboarding/{id}/verification-action", s.onboarding)
		s.route("account-management", "POST", "/api/admin/onboarding/{id}/cancel", s.onboarding)
		s.route("account-management", "GET", "/api/admin/stats", s.analytics)
		s.route("account-management", "POST", "/api/admin/refetch-fid-meta", s.repairFIDs)
		s.route("account-management", "GET", "/api/admin/crawler/status", s.queueStatus)
		s.route("account-management", "GET", "/api/v1/collection/status", s.queueStatus)
	}
}

func (s *Server) Close() {
	if s.aiScheduler != nil {
		s.aiScheduler.close()
	}
	if s.semantic != nil {
		s.semantic.Close()
	}
	if s.exports != nil {
		s.exports.Close()
	}
	if s.analysisRPC != nil {
		_ = s.analysisRPC.Close()
	}
	if s.legacyMedia != nil {
		s.legacyMedia.close()
	}
	s.StopRealtime()
	if s.events != nil {
		s.events.close()
	}
	if s.media != nil {
		s.media.close()
	}
	if s.stopPrune != nil {
		s.stopPrune()
		<-s.pruneDone
	}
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
	if scheme := strings.Join(r.Header.Values("X-Forwarded-Proto"), ","); trusted && scheme != "" {
		return strings.TrimSpace(scheme[strings.LastIndexByte(scheme, ',')+1:]) == "https"
	}
	return r.TLS != nil
}

func (s *Server) startSessionPruning() {
	ctx, cancel := context.WithCancel(context.Background())
	s.stopPrune = cancel
	s.pruneDone = make(chan struct{})
	go func() {
		defer close(s.pruneDone)
		timer := time.NewTicker(24 * time.Hour)
		defer timer.Stop()
		for {
			_, err := s.db.ExecContext(ctx, "delete from user_sessions where expires_at<$1 or revoked_at<$1", time.Now().Unix()-30*86400)
			if err != nil && ctx.Err() == nil {
				log.Printf("session pruning failed: %T", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-timer.C:
			}
		}
	}()
}
