package viewer

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"encoding/base64"
	"errors"
	"log"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/google/uuid"
	"golang.org/x/crypto/scrypt"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
)

// scrypt uses about 16 MiB per derivation. Bound concurrent KDF work as the
// released Node worker pool does, independently of how many clients connect.
var passwordSlots = make(chan struct{}, 4)

func derivePassword(password string, salt []byte) ([]byte, error) {
	passwordSlots <- struct{}{}
	defer func() { <-passwordSlots }()
	return scrypt.Key([]byte(password), salt, 16384, 8, 1, 64)
}

const sessionAge = 7 * 24 * 60 * 60
const dummyHash = "scrypt$16384$8$1$d2VpYm9ncm91cC1kdW1teQ$naW9Hv9bnEvF_MhABNRdqQVSFtV2uquKCsj2qW-kL1DzuGWgw5lN9spH2FQxZxZdMbww73KW6S8_NhmDm_emGw"

var usernamePattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_.-]{2,31}$`)
var taken = apiError{409, "USERNAME_TAKEN", "Username is already registered"}
var closedRegistration = apiError{403, "REGISTRATION_DISABLED", "Registration is disabled"}
var enc = base64.RawURLEncoding

func randomToken(n int) string    { b := make([]byte, n); rand.Read(b); return enc.EncodeToString(b) }
func passwordValid(p string) bool { n := len(utf16.Encode([]rune(p))); return n >= 12 && n <= 256 }
func passwordHash(p string) (string, error) {
	salt := make([]byte, 16)
	rand.Read(salt)
	key, err := derivePassword(p, salt)
	if err != nil {
		return "", err
	}
	return "scrypt$16384$8$1$" + enc.EncodeToString(salt) + "$" + enc.EncodeToString(key), nil
}

func passwordMatches(p, encoded string) bool {
	parts := strings.Split(encoded, "$")
	if len(parts) != 6 || parts[0] != "scrypt" {
		return false
	}
	for i, want := range []float64{16384, 8, 1} {
		n, ok := jsvalue.Number(parts[i+1])
		if !ok || n != want {
			return false
		}
	}
	salt, e := enc.Strict().DecodeString(parts[4])
	want, e2 := enc.Strict().DecodeString(parts[5])
	if e != nil || e2 != nil || len(salt) == 0 || len(want) != 64 || enc.EncodeToString(salt) != parts[4] || enc.EncodeToString(want) != parts[5] {
		return false
	}
	got, e := derivePassword(p, salt)
	return e == nil && subtle.ConstantTimeCompare(got, want) == 1
}

func normalizeName(s string) string { return jsvalue.Lower(jsvalue.Trim(s)) }
func publicUser(u object) object {
	return object{"id": u["id"], "username": u["username"], "role": u["role"]}
}

func sessionCookie(token string, secure bool) string {
	age := sessionAge
	if token == "" {
		age = 0
	}
	c := "wg_session=" + token + "; Path=/; HttpOnly; SameSite=Lax; Max-Age=" + strconv.Itoa(age)
	if secure {
		c += "; Secure"
	}
	return c
}

func userObject(u models.AppUser) object {
	return object{
		"id":          u.ID,
		"username":    u.Username,
		"role":        u.Role,
		"status":      u.Status,
		"lastLoginAt": u.LastLoginAt,
		"createdAt":   u.CreatedAt,
		"updatedAt":   u.UpdatedAt,
	}
}

func (s *Server) event(r *request, actor, target, action, outcome string, detail object) {
	if detail == nil {
		detail = object{}
	}
	ip, _ := s.ingress.client(r.Request)
	var actorPtr, targetPtr, ipPtr, uaPtr *string
	if actor != "" {
		actorPtr = &actor
	}
	if target != "" {
		targetPtr = &target
	}
	if ip != "" {
		ipPtr = &ip
	}
	if ua := r.UserAgent(); ua != "" {
		uaPtr = &ua
	}
	err := s.gdb(r.Context()).Omit("id").Create(&models.SecurityAuditEvent{
		ActorUserID:  actorPtr,
		TargetUserID: targetPtr,
		Action:       action,
		Outcome:      outcome,
		IPAddress:    ipPtr,
		UserAgent:    uaPtr,
		DetailJSON:   jsonBytes(detail),
		CreatedAt:    time.Now().Unix(),
	}).Error
	if err != nil {
		log.Printf("security audit %s failed: %T", action, err)
	}
}

func (s *Server) limited(r *request, key string, n, window int) (any, error) {
	retry, err := s.limiter.consume(r.Context(), key, n, window)
	if err != nil || retry == 0 {
		return nil, err
	}
	r.status = 429
	r.w.Header().Set("Retry-After", strconv.Itoa(retry))
	return object{"code": "RATE_LIMITED", "error": "Too many authentication attempts", "retryAfter": retry}, nil
}

func setupRequired(ctx context.Context, db *gorm.DB) (bool, error) {
	var needed bool
	err := db.WithContext(ctx).Model(&models.AppUser{}).
		Select("COALESCE(bool_or(id = ? AND status = 'pending'), false) AND COUNT(*) FILTER (WHERE status = 'active') = 0", bootstrap).
		Scan(&needed).Error
	return needed, err
}

func lockBootstrap(ctx context.Context, tx *gorm.DB) error {
	var id string
	return tx.WithContext(ctx).Clauses(clause.Locking{Strength: "UPDATE"}).
		Model(&models.AppUser{}).
		Where("id = ?", bootstrap).
		Select("id").
		Take(&id).Error
}

func (s *Server) createUser(ctx context.Context, tx *gorm.DB, name, hash string, initial bool) (object, error) {
	id := uuid.NewString()
	now := time.Now().Unix()
	var err error
	if initial {
		id = bootstrap
		err = tx.WithContext(ctx).Model(&models.AppUser{}).
			Where("id = ? AND status = 'pending'", id).
			Updates(map[string]any{
				"username":      name,
				"password_hash": hash,
				"status":        "active",
				"role":          "admin",
				"updated_at":    now,
			}).Error
	} else {
		if !s.cfg.RegistrationEnabled {
			return nil, closedRegistration
		}
		err = tx.WithContext(ctx).Create(&models.AppUser{
			ID:           id,
			Username:     name,
			PasswordHash: &hash,
			Role:         "user",
			Status:       "active",
			CreatedAt:    now,
			UpdatedAt:    now,
		}).Error
	}
	if constraint(err, "") {
		return nil, taken
	}
	if err != nil {
		return nil, err
	}
	var u models.AppUser
	if err := tx.WithContext(ctx).Where("id = ?", id).Take(&u).Error; err != nil {
		return nil, err
	}
	return userObject(u), nil
}

func insertSession(r *request, tx *gorm.DB, id, token string) error {
	now := time.Now().Unix()
	var uaPtr *string
	if ua := r.UserAgent(); ua != "" {
		uaPtr = &ua
	}
	return tx.WithContext(r.Context()).Omit("id").Create(&models.UserSession{
		UserID:     id,
		TokenHash:  digest(token),
		ExpiresAt:  now + sessionAge,
		LastSeenAt: now,
		CreatedAt:  now,
		UserAgent:  uaPtr,
	}).Error
}

func (s *Server) cookies(r *request, token string) {
	r.w.Header().Add("Set-Cookie", sessionCookie(token, s.secure(r.Request)))
	if s.oidc != nil {
		r.w.Header().Add("Set-Cookie", oidcCookie("wg_oidc_link", "", 0))
	}
}

func (s *Server) identity(r *request) (any, error) {
	ctx := r.Context()
	db := s.gdb(ctx)
	ip, _ := s.ingress.client(r.Request)
	switch r.URL.Path {
	case "/api/auth/status":
		initial, err := setupRequired(ctx, db)
		result := object{"setupRequired": initial, "registrationEnabled": initial || s.cfg.RegistrationEnabled}
		if s.oidc != nil {
			result["lazycatSsoEnabled"] = true
			result["lazycatLinkPending"] = s.oidc.pending(r) != nil
			result["lazycatSetupRequired"] = initial && s.oidc.provision
		}
		return result, err
	case "/api/auth/me":
		var u models.AppUser
		err := db.Select("id, username, role").Where("id = ? AND status = 'active'", r.owner).Take(&u).Error
		if err != nil {
			return nil, err
		}
		return object{"user": object{"id": u.ID, "username": u.Username, "role": u.Role}}, nil
	case "/api/auth/logout":
		err := db.Model(&models.UserSession{}).
			Where("token_hash = ? AND revoked_at IS NULL", digest(literalCookie(r.Request, "wg_session"))).
			Update("revoked_at", time.Now().Unix()).Error
		if err != nil {
			return nil, err
		}
		s.event(r, r.owner, r.owner, "user.logout", "success", nil)
		r.w.Header().Set("Set-Cookie", sessionCookie("", s.secure(r.Request)))
		return object{"ok": true}, nil
	case "/api/auth/change-password":
		return s.changePassword(r)
	}
	register := r.URL.Path == "/api/auth/register"
	name := normalizeName(txt(r.body["username"]))
	password := txt(r.body["password"])
	token := randomToken(32)
	var user object
	var hash string
	if register {
		if !usernamePattern.MatchString(name) {
			return nil, apiError{400, "INVALID_USERNAME", "Username format is invalid"}
		}
		if !passwordValid(password) {
			return nil, apiError{400, "INVALID_PASSWORD", "Password length is invalid"}
		}
		initial, err := setupRequired(ctx, db)
		if err != nil {
			return nil, err
		}
		if initial && s.oidc != nil && s.oidc.provision {
			return nil, apiError{403, "", "Initialize this application by signing in as a LazyCat administrator"}
		}
		if !initial && !s.cfg.RegistrationEnabled {
			return nil, closedRegistration
		}
		if res, err := s.limited(r, "register:ip:"+ip, 20, 3600); res != nil || err != nil {
			return res, err
		}
		hash, err = passwordHash(password)
		if err != nil {
			return nil, err
		}
	} else {
		if res, err := s.limited(r, "login:ip:"+ip, 100, 900); res != nil || err != nil {
			return res, err
		}
		if res, err := s.limited(r, "login:user:"+ip+":"+name, 10, 900); res != nil || err != nil {
			return res, err
		}
		var u models.AppUser
		err := db.Select("id, password_hash").
			Where("username = ? AND status = 'active' AND password_hash IS NOT NULL", name).
			Take(&u).Error
		if err != nil && !isNotFound(err) {
			return nil, err
		}
		if u.PasswordHash != nil {
			hash = *u.PasswordHash
		}
		if hash == "" {
			hash = dummyHash
		}
		if !passwordMatches(password, hash) || u.ID == "" {
			s.event(r, "", u.ID, "user.login", "failure", object{"username": name})
			return nil, apiError{401, "INVALID_CREDENTIALS", "Username or password is incorrect"}
		}
		user = object{"id": u.ID}
	}
	var pending *oidcIdentity
	if s.oidc != nil {
		pending = s.oidc.pending(r)
	}
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		if register {
			if err := lockBootstrap(ctx, tx); err != nil {
				return err
			}
			initial, err := setupRequired(ctx, tx)
			if err != nil {
				return err
			}
			user, err = s.createUser(ctx, tx, name, hash, initial)
			if err != nil {
				return err
			}
		} else {
			var u models.AppUser
			err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
				Select("id, username, role").
				Where("id = ? AND password_hash = ? AND status = 'active'", user["id"], hash).
				Take(&u).Error
			if isNotFound(err) {
				return apiError{401, "INVALID_CREDENTIALS", "Username or password is incorrect"}
			}
			if err != nil {
				return err
			}
			user = object{"id": u.ID, "username": u.Username, "role": u.Role}
			now := time.Now().Unix()
			if err = tx.Model(&models.AppUser{}).Where("id = ?", u.ID).Updates(map[string]any{"last_login_at": now, "updated_at": now}).Error; err != nil {
				return err
			}
		}
		if register {
			return nil
		}
		return insertSession(r, tx, txt(user["id"]), token)
	})
	if err != nil {
		var e apiError
		if errors.As(err, &e) && e.code == "INVALID_CREDENTIALS" {
			s.event(r, txt(user["id"]), txt(user["id"]), "user.login", "failure", object{"username": name, "reason": "credentials_changed"})
			return nil, apiError{401, e.code, "Username or password is incorrect"}
		}
		return nil, err
	}
	id := txt(user["id"])
	if pending != nil {
		err = s.bindPending(r, *pending, id, hash)
		if err != nil {
			if register {
				return nil, errors.New("unable to bind registered identity")
			}
			if revokeErr := db.Model(&models.UserSession{}).
				Where("token_hash = ? AND revoked_at IS NULL", digest(token)).
				Update("revoked_at", time.Now().Unix()).Error; revokeErr != nil {
				return nil, revokeErr
			}
			r.w.Header().Set("Set-Cookie", sessionCookie("", s.secure(r.Request)))
			var conflict apiError
			if errors.As(err, &conflict) && conflict.status == 409 {
				return nil, conflict
			}
			return nil, apiError{403, "", "Unable to link LazyCat identity to this account"}
		}
	}
	if register {
		if err := s.txGorm(ctx, func(tx *gorm.DB) error { return insertSession(r, tx, id, token) }); err != nil {
			return nil, err
		}
	}
	s.cookies(r, token)
	var detail object
	action := "user.login"
	if register {
		r.status = 201
		action = "user.register"
		detail = object{"role": user["role"]}
	} else {
		s.limiter.reset(ctx, "login:user:"+ip+":"+name)
	}
	if pending != nil {
		s.event(r, id, id, "user.link.lazycat", "success", nil)
	}
	s.event(r, id, id, action, "success", detail)
	return object{"user": publicUser(user)}, nil
}

func (s *Server) changePassword(r *request) (any, error) {
	ctx := r.Context()
	db := s.gdb(ctx)
	current := digest(literalCookie(r.Request, "wg_session"))
	key := "password-change:session:" + current
	if res, err := s.limited(r, key, 5, 900); res != nil || err != nil {
		return res, err
	}
	next := txt(r.body["newPassword"])
	if !passwordValid(next) {
		return nil, apiError{400, "INVALID_PASSWORD", "Password length is invalid"}
	}
	var u models.AppUser
	err := db.Select("password_hash").Where("id = ? AND status = 'active'", r.owner).Take(&u).Error
	if err != nil && !isNotFound(err) {
		return nil, err
	}
	prev := ""
	if u.PasswordHash != nil {
		prev = *u.PasswordHash
	}
	if !passwordMatches(txt(r.body["currentPassword"]), prev) {
		s.event(r, r.owner, r.owner, "user.password.change", "failure", nil)
		return nil, apiError{401, "INVALID_CURRENT_PASSWORD", "Current password is incorrect"}
	}
	hash, err := passwordHash(next)
	if err != nil {
		return nil, err
	}
	err = s.txGorm(ctx, func(tx *gorm.DB) error {
		now := time.Now().Unix()
		res := tx.Model(&models.AppUser{}).
			Where("id = ? AND status = 'active' AND password_hash = ?", r.owner, prev).
			Updates(map[string]any{"password_hash": hash, "updated_at": now})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return apiError{409, "PASSWORD_CHANGED_CONCURRENTLY", "Password changed concurrently; retry"}
		}
		return tx.Model(&models.UserSession{}).
			Where("user_id = ? AND token_hash <> ? AND revoked_at IS NULL", r.owner, current).
			Update("revoked_at", now).Error
	})
	if err != nil {
		return nil, err
	}
	s.event(r, r.owner, r.owner, "user.password.change", "success", nil)
	s.limiter.reset(ctx, key)
	return object{"ok": true}, nil
}

func (s *Server) bindPending(r *request, i oidcIdentity, id, expected string) error {
	base, _ := url.Parse(s.cfg.PublicBaseURL)
	if r.Header.Get("Origin") != base.Scheme+"://"+base.Host {
		return errors.New("cross-origin identity binding")
	}
	return s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var active string
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Model(&models.AppUser{}).
			Where("id = ? AND status = 'active' AND password_hash = ?", id, expected).
			Select("id").
			Take(&active).Error
		if err != nil {
			return err
		}
		return linkIdentity(r.Context(), tx, i, active)
	})
}
