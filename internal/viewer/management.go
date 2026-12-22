package viewer

import (
	"context"
	"log"
	"net/http"
	"strings"
	"time"

	"weibogroup/internal/models"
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
		s.route("identity", "POST", "/api/admin/application-users/batch-delete", s.manageUsers)
		s.route("identity", "PATCH", "/api/admin/application-users/{userId}", s.manageUsers)
		s.route("identity", "DELETE", "/api/admin/application-users/{userId}", s.manageUsers)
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
		s.route("account-management", "GET", "/api/admin/stats/timeseries", s.analytics)
		s.route("account-management", "GET", "/api/admin/stats/users", s.analytics)
		s.route("account-management", "GET", "/api/admin/stats/keyword", s.analytics)
		s.route("account-management", "POST", "/api/admin/refetch-fid-meta", s.repairFIDs)
		s.route("account-management", "GET", "/api/admin/crawler/status", s.queueStatus)
		s.route("account-management", "GET", "/api/v1/collection/status", s.queueStatus)
	}
}

func (s *Server) Close() {
	if s.browserLogins != nil {
		s.browserLogins.Close()
	}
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
	if s.auditor != nil {
		s.auditor.close()
	}
}

func constraint(err error, name string) bool {
	return models.IsUniqueViolation(err, name)
}

func (s *Server) secure(r *http.Request) bool {
	_, trusted := s.ingress.client(r)
	if scheme := strings.Join(r.Header.Values("X-Forwarded-Proto"), ","); trusted && scheme != "" {
		return strings.TrimSpace(scheme[strings.LastIndexByte(scheme, ',')+1:]) == "https"
	}
	return r.TLS != nil
}

var sessionPruneInitialDelay = 30 * time.Second

func (s *Server) startSessionPruning() {
	if s.orm == nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	s.stopPrune = cancel
	s.pruneDone = make(chan struct{})
	go func() {
		defer close(s.pruneDone)
		if sessionPruneInitialDelay > 0 {
			timer := time.NewTimer(sessionPruneInitialDelay)
			select {
			case <-ctx.Done():
				timer.Stop()
				return
			case <-timer.C:
			}
		}
		timer := time.NewTicker(24 * time.Hour)
		defer timer.Stop()
		for {
			cutoff := time.Now().Unix() - 30*86400
			if err := s.gdb(ctx).Where("expires_at < ? OR revoked_at < ?", cutoff, cutoff).Delete(&models.UserSession{}).Error; err != nil && ctx.Err() == nil {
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
