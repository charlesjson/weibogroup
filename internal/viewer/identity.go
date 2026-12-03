package viewer

import (
	"context"
	"crypto/rand"
	"crypto/subtle"
	"database/sql"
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

	"weibogroup/internal/jsvalue"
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

const userFields = `id,username,role,status,last_login_at "lastLoginAt",created_at "createdAt",updated_at "updatedAt"`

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

func (s *Server) event(r *request, actor, target, action, outcome string, detail object) {
	if detail == nil {
		detail = object{}
	}
	ip, _ := s.ingress.client(r.Request)
	_, err := s.db.ExecContext(r.Context(), `insert into security_audit_events(actor_user_id,target_user_id,action,outcome,ip_address,user_agent,detail_json,created_at) values($1,$2,$3,$4,$5,$6,$7,`+epoch+`)`, opt(actor), opt(target), action, outcome, opt(ip), opt(r.UserAgent()), string(jsonBytes(detail)))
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

func setupRequired(ctx context.Context, q queryer) (bool, error) {
	var needed bool
	err := q.QueryRowContext(ctx, `select coalesce(bool_or(id=$1 and status='pending'),false) and count(*) filter(where status='active')=0 from app_users`, bootstrap).Scan(&needed)
	return needed, err
}

func lockBootstrap(ctx context.Context, tx *sql.Tx) error {
	var id string
	return tx.QueryRowContext(ctx, "select id from app_users where id=$1 for update", bootstrap).Scan(&id)
}

func (s *Server) createUser(ctx context.Context, tx *sql.Tx, name, hash string, initial bool) (object, error) {
	id := uuid.NewString()
	var err error
	if initial {
		id = bootstrap
		_, err = tx.ExecContext(ctx, "update app_users set username=$1,password_hash=$2,status='active',role='admin',updated_at="+epoch+" where id=$3 and status='pending'", name, hash, id)
	} else {
		if !s.cfg.RegistrationEnabled {
			return nil, closedRegistration
		}
		_, err = tx.ExecContext(ctx, "insert into app_users(id,username,password_hash,role,status,created_at,updated_at) values($1,$2,$3,'user','active',"+epoch+","+epoch+")", id, name, hash)
	}
	if constraint(err, "") {
		return nil, taken
	}
	if err != nil {
		return nil, err
	}
	return row(ctx, tx, "select "+userFields+" from app_users where id=$1", id)
}

func insertSession(r *request, tx *sql.Tx, id, token string) error {
	_, err := tx.ExecContext(r.Context(), "insert into user_sessions(user_id,token_hash,expires_at,last_seen_at,created_at,user_agent) values($1,$2,$3,"+epoch+","+epoch+",$4)", id, digest(token), time.Now().Unix()+sessionAge, opt(r.UserAgent()))
	return err
}

func (s *Server) cookies(r *request, token string) {
	r.w.Header().Add("Set-Cookie", sessionCookie(token, s.secure(r.Request)))
	if s.oidc != nil {
		r.w.Header().Add("Set-Cookie", oidcCookie("wg_oidc_link", "", 0))
	}
}

func (s *Server) identity(r *request) (any, error) {
	ctx := r.Context()
	ip, _ := s.ingress.client(r.Request)
	switch r.URL.Path {
	case "/api/auth/status":
		initial, err := setupRequired(ctx, s.db)
		result := object{"setupRequired": initial, "registrationEnabled": initial || s.cfg.RegistrationEnabled}
		if s.oidc != nil {
			result["lazycatSsoEnabled"] = true
			result["lazycatLinkPending"] = s.oidc.pending(r) != nil
			result["lazycatSetupRequired"] = initial && s.oidc.provision
		}
		return result, err
	case "/api/auth/me":
		u, err := row(ctx, s.db, "select id,username,role from app_users where id=$1 and status='active'", r.owner)
		return object{"user": u}, err
	case "/api/auth/logout":
		_, err := s.db.ExecContext(ctx, "update user_sessions set revoked_at="+epoch+" where token_hash=$1 and revoked_at is null", digest(literalCookie(r.Request, "wg_session")))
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
		initial, err := setupRequired(ctx, s.db)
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
		var id string
		err := s.db.QueryRowContext(ctx, "select id,password_hash from app_users where username=$1 and status='active' and password_hash is not null", name).Scan(&id, &hash)
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			return nil, err
		}
		if hash == "" {
			hash = dummyHash
		}
		if !passwordMatches(password, hash) || id == "" {
			s.event(r, "", id, "user.login", "failure", object{"username": name})
			return nil, apiError{401, "INVALID_CREDENTIALS", "Username or password is incorrect"}
		}
		user = object{"id": id}
	}
	var pending *oidcIdentity
	if s.oidc != nil {
		pending = s.oidc.pending(r)
	}
	err := transaction(ctx, s.db, func(tx *sql.Tx) error {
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
			u, err := row(ctx, tx, "select id,username,role from app_users where id=$1 and password_hash=$2 and status='active' for update", user["id"], hash)
			if errors.Is(err, sql.ErrNoRows) {
				return apiError{401, "INVALID_CREDENTIALS", "Username or password is incorrect"}
			}
			if err != nil {
				return err
			}
			user = u
			if _, err = tx.ExecContext(ctx, "update app_users set last_login_at="+epoch+",updated_at="+epoch+" where id=$1", user["id"]); err != nil {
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
			if _, revokeErr := s.db.ExecContext(ctx, "update user_sessions set revoked_at="+epoch+" where token_hash=$1 and revoked_at is null", digest(token)); revokeErr != nil {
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
		if err := transaction(ctx, s.db, func(tx *sql.Tx) error { return insertSession(r, tx, id, token) }); err != nil {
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
	current := digest(literalCookie(r.Request, "wg_session"))
	key := "password-change:session:" + current
	if res, err := s.limited(r, key, 5, 900); res != nil || err != nil {
		return res, err
	}
	next := txt(r.body["newPassword"])
	if !passwordValid(next) {
		return nil, apiError{400, "INVALID_PASSWORD", "Password length is invalid"}
	}
	var prev string
	err := s.db.QueryRowContext(ctx, "select password_hash from app_users where id=$1 and status='active'", r.owner).Scan(&prev)
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	if !passwordMatches(txt(r.body["currentPassword"]), prev) {
		s.event(r, r.owner, r.owner, "user.password.change", "failure", nil)
		return nil, apiError{401, "INVALID_CURRENT_PASSWORD", "Current password is incorrect"}
	}
	hash, err := passwordHash(next)
	if err != nil {
		return nil, err
	}
	err = transaction(ctx, s.db, func(tx *sql.Tx) error {
		res, err := tx.ExecContext(ctx, "update app_users set password_hash=$3,updated_at="+epoch+" where id=$1 and status='active' and password_hash=$2", r.owner, prev, hash)
		if err != nil {
			return err
		}
		n, err := res.RowsAffected()
		if err != nil {
			return err
		}
		if n == 0 {
			return apiError{409, "PASSWORD_CHANGED_CONCURRENTLY", "Password changed concurrently; retry"}
		}
		_, err = tx.ExecContext(ctx, "update user_sessions set revoked_at="+epoch+" where user_id=$1 and token_hash<>$2 and revoked_at is null", r.owner, current)
		return err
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
	return transaction(r.Context(), s.db, func(tx *sql.Tx) error {
		var active string
		err := tx.QueryRowContext(r.Context(), "select id from app_users where id=$1 and status='active' and password_hash=$2 for update", id, expected).Scan(&active)
		if err != nil {
			return err
		}
		return linkIdentity(r.Context(), tx, i, active)
	})
}
