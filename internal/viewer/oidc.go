package viewer

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"os"
	"slices"
	"strings"
	"sync"
	"time"

	jose "github.com/go-jose/go-jose/v4"
	"github.com/go-jose/go-jose/v4/jwt"
	"github.com/google/uuid"
	whatwg "github.com/nlnwa/whatwg-url/url"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
)

const oidcAge = 600

type oidcIdentity struct {
	Issuer        string `json:"issuer"`
	Subject       string `json:"subject"`
	Administrator bool   `json:"administrator"`
	Username      string `json:"username,omitempty"`
}
type discovery struct {
	Issuer    string `json:"issuer"`
	Authorize string `json:"authorization_endpoint"`
	Token     string `json:"token_endpoint"`
	Keys      string `json:"jwks_uri"`
}
type issuerClient struct {
	issuer, id, secret, redirect string
	provision                    bool
	mu                           sync.Mutex
	document                     *discovery
	keysMu                       sync.Mutex
	keysAt                       time.Time
	keys                         []jose.JSONWebKey
	client                       http.Client
}

func newIssuer(public string) (*issuerClient, error) {
	issuer, id, secret := os.Getenv("OIDC_ISSUER_URI"), os.Getenv("OIDC_CLIENT_ID"), os.Getenv("OIDC_CLIENT_SECRET")
	if os.Getenv("WEIBOGROUP_EDITION") == "standalone" || issuer == "" || id == "" || secret == "" {
		return nil, nil
	}
	u, err := url.Parse(issuer)
	base, e := url.Parse(public)
	if err != nil || e != nil || u.Scheme != "https" || base.Scheme != "https" || u.Host == "" || base.Host == "" || u.User != nil {
		return nil, errors.New("OIDC requires HTTPS")
	}
	return &issuerClient{issuer: issuer, id: id, secret: secret, redirect: base.ResolveReference(&url.URL{Path: "/auth/lazycat/callback"}).String(), provision: os.Getenv("WEIBOGROUP_MIGRATION_MODE") == "false", client: http.Client{Timeout: 10 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}, nil
}

func (o *issuerClient) fetch(req *http.Request, v any) error {
	res, err := o.client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return errors.New("OIDC provider error")
	}
	return json.NewDecoder(io.LimitReader(res.Body, 1<<20)).Decode(v)
}

func (o *issuerClient) discover(ctx context.Context) (*discovery, error) {
	o.mu.Lock()
	defer o.mu.Unlock()
	if o.document != nil {
		return o.document, nil
	}
	req, err := http.NewRequestWithContext(ctx, "GET", strings.TrimSuffix(o.issuer, "/")+"/.well-known/openid-configuration", nil)
	if err != nil {
		return nil, err
	}
	var doc discovery
	if err = o.fetch(req, &doc); err != nil {
		return nil, err
	}
	if doc.Issuer != o.issuer {
		return nil, errors.New("issuer mismatch")
	}
	origin, err := whatwg.Parse(o.issuer)
	if err != nil {
		return nil, errors.New("invalid issuer URL")
	}
	for _, ep := range []*string{&doc.Authorize, &doc.Token, &doc.Keys} {
		u, err := whatwg.Parse(*ep)
		if err != nil || u.Scheme() != "https" || u.Host() != origin.Host() || u.Username() != "" || u.Password() != "" {
			return nil, errors.New("invalid provider endpoint")
		}
		// Use the same canonical HTTPS endpoint for the check and the request.
		*ep = u.Href(false)
	}
	o.document = &doc
	return &doc, nil
}

func oidcCookie(name, value string, age int) string {
	return name + "=" + value + "; Path=/; HttpOnly; Secure; SameSite=Lax; Max-Age=" + string(jsonBytes(age))
}

func (o *issuerClient) seal(v object, purpose string) string {
	v["purpose"] = purpose
	v["expires"] = time.Now().Unix() + oidcAge
	payload := enc.EncodeToString(jsonBytes(v))
	mac := hmac.New(sha256.New, []byte(o.secret))
	mac.Write([]byte(payload))
	return payload + "." + enc.EncodeToString(mac.Sum(nil))
}

func (o *issuerClient) open(value, purpose string) object {
	if len(value) > 4096 {
		return nil
	}
	p, s, ok := strings.Cut(value, ".")
	sig, err := enc.DecodeString(s)
	if !ok || err != nil {
		return nil
	}
	mac := hmac.New(sha256.New, []byte(o.secret))
	mac.Write([]byte(p))
	if !hmac.Equal(sig, mac.Sum(nil)) {
		return nil
	}
	b, err := enc.DecodeString(p)
	var v object
	if err != nil || json.Unmarshal(b, &v) != nil || v["purpose"] != purpose {
		return nil
	}
	exp, _ := v["expires"].(float64)
	if exp <= float64(time.Now().Unix()) || float64(int64(exp)) != exp {
		return nil
	}
	return v
}

func (o *issuerClient) pending(r *request) *oidcIdentity {
	v := o.open(literalCookie(r.Request, "wg_oidc_link"), "link")
	if txt(v["issuer"]) != o.issuer || txt(v["subject"]) == "" {
		return nil
	}
	return &oidcIdentity{Issuer: o.issuer, Subject: txt(v["subject"])}
}

func (s *Server) oidcStart(r *request) (any, error) {
	o := s.oidc
	doc, err := o.discover(r.Context())
	if err != nil {
		return nil, apiError{503, "", "LazyCat sign-in is temporarily unavailable"}
	}
	state, nonce, verifier := randomToken(32), randomToken(32), randomToken(32)
	sum := sha256.Sum256([]byte(verifier))
	u, _ := url.Parse(doc.Authorize)
	u.RawQuery = url.Values{"response_type": {"code"}, "client_id": {o.id}, "redirect_uri": {o.redirect}, "scope": {"openid profile groups"}, "state": {state}, "nonce": {nonce}, "code_challenge_method": {"S256"}, "code_challenge": {enc.EncodeToString(sum[:])}}.Encode()
	r.status = 302
	r.w.Header().Set("Cache-Control", "no-store")
	r.w.Header().Set("Set-Cookie", oidcCookie("wg_oidc_flow", o.seal(object{"state": state, "nonce": nonce, "verifier": verifier, "callback": callback(r.q.Get("callback"))}, "flow"), oidcAge))
	r.w.Header().Set("Location", u.String())
	return nil, nil
}

func jsURI(s string) string {
	v := strings.ReplaceAll(url.QueryEscape(s), "+", "%20")
	return strings.NewReplacer("%21", "!", "%27", "'", "%28", "(", "%29", ")", "%2A", "*").Replace(v)
}

func (o *issuerClient) complete(r *request) (*oidcIdentity, string, error) {
	flow := o.open(literalCookie(r.Request, "wg_oidc_flow"), "flow")
	invalid := errors.New("invalid OIDC flow")
	if r.q.Get("code") == "" || txt(flow["state"]) == "" || flow["state"] != r.q.Get("state") || txt(flow["nonce"]) == "" || txt(flow["verifier"]) == "" {
		return nil, "", invalid
	}
	doc, err := o.discover(r.Context())
	if err != nil {
		return nil, "", err
	}
	form := url.Values{"grant_type": {"authorization_code"}, "code": {r.q.Get("code")}, "redirect_uri": {o.redirect}, "code_verifier": {txt(flow["verifier"])}}
	req, err := http.NewRequestWithContext(r.Context(), "POST", doc.Token, strings.NewReader(form.Encode()))
	if err != nil {
		return nil, "", err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Authorization", "Basic "+base64.StdEncoding.EncodeToString([]byte(jsURI(o.id)+":"+jsURI(o.secret))))
	var tokens struct {
		ID string `json:"id_token"`
	}
	if err = o.fetch(req, &tokens); err != nil {
		return nil, "", err
	}
	signed, err := jwt.ParseSigned(tokens.ID, []jose.SignatureAlgorithm{jose.RS256})
	if err != nil {
		return nil, "", invalid
	}
	keys, err := o.signingKeys(r.Context(), doc.Keys, signed.Headers[0].KeyID)
	if err != nil {
		return nil, "", err
	}
	var custom object
	valid := false
	for _, key := range keys {
		if signed.Claims(key.Key, &custom) == nil {
			valid = true
			break
		}
	}
	if !valid {
		return nil, "", invalid
	}
	// Claim names are case-sensitive in the released JS verifier. Decode
	// only exact registered names with go-jose before validating them.
	registered := object{}
	for _, k := range []string{"iss", "sub", "aud", "iat", "exp", "nbf"} {
		if value, present := custom[k]; present {
			registered[k] = value
		}
	}
	var c jwt.Claims
	if json.Unmarshal(jsonBytes(registered), &c) != nil {
		return nil, "", invalid
	}
	now := time.Now().Unix()
	issued, issuedOK := custom["iat"].(float64)
	expiry, expiryOK := custom["exp"].(float64)
	if !issuedOK || !expiryOK || expiry <= float64(now) || issued > float64(now) || float64(now)-issued > oidcAge || c.Subject == "" {
		return nil, "", invalid
	}
	if before, ok := custom["nbf"]; ok {
		n, ok := before.(float64)
		if !ok || n > float64(now) {
			return nil, "", invalid
		}
	}
	if c.ValidateWithLeeway(jwt.Expected{Issuer: o.issuer, AnyAudience: jwt.Audience{o.id}, Time: time.Unix(now, 0)}, 0) != nil || custom["nonce"] != flow["nonce"] {
		return nil, "", invalid
	}
	azp, hasAzp := custom["azp"]
	if (hasAzp || len(c.Audience) > 1) && azp != o.id {
		return nil, "", invalid
	}
	identity := &oidcIdentity{Issuer: o.issuer, Subject: c.Subject, Username: txt(custom["preferred_username"])}
	if groups, ok := custom["groups"].([]any); ok {
		for _, g := range groups {
			if g == "ADMIN" {
				identity.Administrator = true
			}
		}
	}
	return identity, callback(txt(flow["callback"])), nil
}

func linkIdentity(ctx context.Context, tx *gorm.DB, i oidcIdentity, id string) error {
	now := time.Now().Unix()
	err := tx.WithContext(ctx).
		Clauses(clause.OnConflict{DoNothing: true}).
		Create(&models.ExternalIdentity{
			Issuer:    i.Issuer,
			Subject:   i.Subject,
			UserID:    id,
			CreatedAt: now,
		}).Error
	if err != nil {
		return err
	}
	var actual string
	if err = tx.WithContext(ctx).Model(&models.ExternalIdentity{}).
		Where("issuer = ? AND subject = ?", i.Issuer, i.Subject).
		Select("user_id").
		Take(&actual).Error; err != nil {
		return err
	}
	if actual != id {
		return apiError{409, "", "Unable to link LazyCat identity to this account"}
	}
	return nil
}

func (s *Server) oidcCallback(r *request) (any, error) {
	o := s.oidc
	r.w.Header().Set("Cache-Control", "no-store")
	flowExpired := oidcCookie("wg_oidc_flow", "", 0)
	i, path, err := o.complete(r)
	if err != nil {
		r.w.Header().Set("Set-Cookie", flowExpired)
		return nil, apiError{401, "", "LazyCat sign-in failed; start sign-in again"}
	}
	ctx := r.Context()
	var id string
	session := randomToken(32)
	created := false
	err = s.txGorm(ctx, func(tx *gorm.DB) error {
		if err := lockBootstrap(ctx, tx); err != nil {
			return err
		}
		err := tx.WithContext(ctx).Model(&models.ExternalIdentity{}).
			Where("issuer = ? AND subject = ?", i.Issuer, i.Subject).
			Select("user_id").
			Take(&id).Error
		if isNotFound(err) {
			if !o.provision {
				return nil
			}
			initial, err := setupRequired(ctx, tx)
			if err != nil {
				return err
			}
			if initial && !i.Administrator {
				return apiError{403, "", "A LazyCat administrator must initialize this application first"}
			}
			if !initial && !s.cfg.RegistrationEnabled {
				return apiError{403, "", "Account registration is unavailable for this identity"}
			}
			name := normalizeName(i.Username)
			var used bool
			if usernamePattern.MatchString(name) {
				var count int64
				if err := tx.WithContext(ctx).Model(&models.AppUser{}).Where("username = ?", name).Count(&count).Error; err != nil {
					return err
				}
				used = count > 0
			} else {
				used = true
			}
			if used {
				name = "lc." + strings.ReplaceAll(uuid.NewString(), "-", "")[:24]
			}
			hash, err := passwordHash(randomToken(48))
			if err != nil {
				return err
			}
			u, err := s.createUser(ctx, tx, name, hash, initial)
			if err != nil {
				return err
			}
			id = txt(u["id"])
			if err = linkIdentity(ctx, tx, *i, id); err != nil {
				return err
			}
			created = true
		} else if err != nil {
			return err
		}
		now := time.Now().Unix()
		res := tx.WithContext(ctx).Model(&models.AppUser{}).
			Where("id = ? AND status = 'active' AND password_hash IS NOT NULL", id).
			Updates(map[string]any{"last_login_at": now, "updated_at": now})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return apiError{403, "", "Linked application account is unavailable"}
		}
		return insertSession(r, tx, id, session)
	})
	if err != nil {
		var e apiError
		if errors.As(err, &e) && e.status == 403 {
			if e.message == "Account registration is unavailable for this identity" {
				r.w.Header().Set("Set-Cookie", flowExpired)
			}
			return nil, e
		}
		r.w.Header().Set("Set-Cookie", flowExpired)
		return nil, apiError{401, "", "LazyCat sign-in failed; start sign-in again"}
	}
	r.status = 302
	if id == "" {
		v := object{"issuer": i.Issuer, "subject": i.Subject, "administrator": i.Administrator}
		if i.Username != "" {
			v["username"] = i.Username
		}
		r.w.Header().Add("Set-Cookie", flowExpired)
		r.w.Header().Add("Set-Cookie", oidcCookie("wg_oidc_link", o.seal(v, "link"), oidcAge))
		r.w.Header().Set("Location", "/login?callback="+formValue(path))
		return nil, nil
	}
	r.w.Header().Add("Set-Cookie", sessionCookie(session, s.secure(r.Request)))
	r.w.Header().Add("Set-Cookie", flowExpired)
	r.w.Header().Add("Set-Cookie", oidcCookie("wg_oidc_link", "", 0))
	r.w.Header().Set("Location", path)
	if created {
		s.event(r, id, id, "user.register.lazycat", "success", nil)
	}
	s.event(r, id, id, "user.login.lazycat", "success", nil)
	return nil, nil
}

// Match the released remote-JWKS cache: ten-minute freshness and a
// thirty-second cooldown before refreshing an unknown key identifier.
func (o *issuerClient) signingKeys(ctx context.Context, endpoint, kid string) ([]jose.JSONWebKey, error) {
	o.keysMu.Lock()
	defer o.keysMu.Unlock()
	match := func() []jose.JSONWebKey {
		var out []jose.JSONWebKey
		for _, key := range o.keys {
			if kid == "" || kid == key.KeyID {
				out = append(out, key)
			}
		}
		return out
	}
	if time.Since(o.keysAt) < 10*time.Minute {
		found := match()
		if len(found) > 0 || time.Since(o.keysAt) < 30*time.Second {
			return found, nil
		}
	}
	req, err := http.NewRequestWithContext(ctx, "GET", endpoint, nil)
	if err != nil {
		return nil, err
	}
	var doc struct{ Keys []json.RawMessage }
	if err = o.fetch(req, &doc); err != nil {
		return nil, err
	}
	var keys []jose.JSONWebKey
	for _, raw := range doc.Keys {
		var desc struct {
			Kty, Use, Alg string
			Ops           []string `json:"key_ops"`
		}
		if json.Unmarshal(raw, &desc) != nil || desc.Kty != "RSA" || desc.Use != "" && desc.Use != "sig" || desc.Alg != "" && desc.Alg != "RS256" || desc.Ops != nil && !slices.Contains(desc.Ops, "verify") {
			continue
		}
		var key jose.JSONWebKey
		if json.Unmarshal(raw, &key) == nil && key.Valid() && key.IsPublic() {
			keys = append(keys, key)
		}
	}
	o.keys = keys
	o.keysAt = time.Now()
	return match(), nil
}
