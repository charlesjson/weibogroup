package workerconfig

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"os"
	"regexp"
	"strconv"
	"strings"

	whatwg "github.com/nlnwa/whatwg-url/url"
	"gopkg.in/yaml.v3"
)

// Application is the shared configuration of the archive viewer and collector.
// Load continues to implement the distinct file/env/LazyCat rules of the three existing workers.
type Application struct {
	Config                   `yaml:",inline"`
	ChatURL                  string  `json:"chatUrl" yaml:"chatUrl"`
	ProfileDir               string  `json:"profileDir" yaml:"profileDir"`
	ProfilesRootDir          string  `json:"profilesRootDir" yaml:"profilesRootDir"`
	CaptureDir               string  `json:"captureDir" yaml:"captureDir"`
	PollIntervalMS           float64 `json:"pollIntervalMs" yaml:"pollIntervalMs"`
	ContactSyncIntervalMS    int     `json:"contactSyncIntervalMs" yaml:"contactSyncIntervalMs"`
	RealtimeEnabled          bool    `json:"realtimeEnabled" yaml:"realtimeEnabled"`
	RealtimeConnectTimeoutMS float64 `json:"realtimeConnectTimeoutMs" yaml:"realtimeConnectTimeoutMs"`
	HistoryScrollPages       float64 `json:"historyScrollPages" yaml:"historyScrollPages"`
	QueryCount               int     `json:"queryCount" yaml:"queryCount"`
	RedisURL                 string  `json:"redisUrl,omitempty" yaml:"redisUrl"`
	RedisChannel             string  `json:"redisChannel" yaml:"redisChannel"`
	RedisConnectTimeoutMS    float64 `json:"redisConnectTimeoutMs" yaml:"redisConnectTimeoutMs"`
	RegistrationEnabled      bool    `json:"registrationEnabled" yaml:"-"`
}

const DefaultRedisChannel = "weibogroup:group-updates"

func firstNonempty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// ECMAScript WhiteSpace and LineTerminator, as accepted by the reference
// runtime. This cutset is independent of the Go toolchain's Unicode tables.
const jsWhitespace = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005" +
	"\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

func trimJS(s string) string { return strings.Trim(s, jsWhitespace) }

// The TS defaults for these string fields use || rather than ??.
func selectedString(value any, fallback string) (string, bool) {
	if !jsTruthy(value) {
		return fallback, true
	}
	s, ok := value.(string)
	return s, ok
}

func jsTruthy(value any) bool {
	switch v := value.(type) {
	case nil:
		return false
	case bool:
		return v
	case string:
		return v != ""
	case float64:
		return v != 0 && !math.IsNaN(v)
	default:
		return true
	}
}

var decimalNumber = regexp.MustCompile(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$`)

// The listener, timeouts and relational guards consume numeric scalar values.
// queryCount and contactSyncIntervalMs instead require Number.isInteger.
func scalarNumber(value any) (float64, bool) {
	switch v := value.(type) {
	case float64:
		return v, !math.IsNaN(v) && !math.IsInf(v, 0)
	case bool:
		if v {
			return 1, true
		}
		return 0, true
	case string:
		s := trimJS(v)
		if s == "" {
			return 0, true
		}
		if decimalNumber.MatchString(s) {
			n, err := strconv.ParseFloat(s, 64)
			return n, err == nil
		}
		if len(s) < 3 || s[0] != '0' {
			return 0, false
		}
		var base int
		switch s[1] {
		case 'b', 'B':
			base = 2
		case 'o', 'O':
			base = 8
		case 'x', 'X':
			base = 16
		default:
			return 0, false
		}
		if s[2] == '+' || s[2] == '-' {
			return 0, false
		}
		n, ok := new(big.Int).SetString(s[2:], base)
		if !ok {
			return 0, false
		}
		f, _ := n.Float64()
		return f, !math.IsInf(f, 0)
	default:
		return 0, false
	}
}

// Keep the source spelling separately: the default public URL interpolates it
// before Node converts the listener port.
func listenPort(raw any) (int, string, error) {
	if raw == nil {
		return 8787, "8787", nil
	}
	var text string
	switch v := raw.(type) {
	case float64:
		text = strconv.FormatFloat(v, 'f', -1, 64)
	case string:
		text = v
	default:
		return 0, "", errors.New("invalid webPort")
	}
	n, ok := scalarNumber(raw)
	if !ok || n < 1 || n > 65535 || math.Trunc(n) != n {
		return 0, "", errors.New("invalid webPort")
	}
	return int(n), text, nil
}

// LoadApplication uses the explicit path (or WEIBO_CHAT_CONFIG), then the same
// relative fallback paths as the released TS entry points. Paths in the file
// remain relative to the process working directory.
func LoadApplication(path string) (Application, error) {
	cfg := Application{
		Config:                   Config{WebPort: 8787},
		PollIntervalMS:           15000,
		ContactSyncIntervalMS:    900000,
		RealtimeEnabled:          true,
		RealtimeConnectTimeoutMS: 30000,
		HistoryScrollPages:       30,
		QueryCount:               20,
		RedisConnectTimeoutMS:    2000,
		RegistrationEnabled:      true,
	}
	doc, err := applicationDocument(firstNonempty(path, os.Getenv("WEIBO_CHAT_CONFIG")))
	if err != nil {
		return cfg, err
	}
	// The released loader ignores non-string values for these optional fields.
	cfg.Timezone, _ = doc["timezone"].(string)
	cfg.ProfilesRootDir, _ = doc["profilesRootDir"].(string)
	cfg.PublicBaseURL, _ = doc["publicBaseUrl"].(string)
	cfg.RedisChannel, _ = doc["redisChannel"].(string)
	for _, field := range []struct {
		key      string
		target   *int
		min, max float64
	}{
		{"queryCount", &cfg.QueryCount, 1, 50},
		{"contactSyncIntervalMs", &cfg.ContactSyncIntervalMS, 60000, 86400000},
	} {
		if raw := doc[field.key]; raw != nil {
			n, ok := raw.(float64)
			if !ok || !(n >= field.min && n <= field.max && n == math.Trunc(n)) {
				return cfg, fmt.Errorf("invalid %s", field.key)
			}
			*field.target = int(n)
		}
	}
	for key, target := range map[string]*float64{
		"pollIntervalMs":           &cfg.PollIntervalMS,
		"historyScrollPages":       &cfg.HistoryScrollPages,
		"realtimeConnectTimeoutMs": &cfg.RealtimeConnectTimeoutMS,
		"redisConnectTimeoutMs":    &cfg.RedisConnectTimeoutMS,
	} {
		if value := doc[key]; value != nil {
			n, ok := scalarNumber(value)
			if !ok {
				return cfg, fmt.Errorf("invalid %s", key)
			}
			*target = n
		}
	}
	if value := doc["realtimeEnabled"]; value != nil {
		cfg.RealtimeEnabled = jsTruthy(value)
	}
	if doc["accounts"] != nil || doc["targetGroups"] != nil {
		return cfg, errors.New("static accounts/targetGroups config is no longer supported")
	}
	llm, _ := doc["llm"].(map[string]any)
	protocol, _ := llm["protocol"].(string)
	if v, ok := os.LookupEnv("LLM_PROTOCOL"); ok {
		protocol = v
	}
	switch protocol {
	case "responses", "chat-completions", "anthropic-messages":
	default:
		return cfg, errors.New("LLM_PROTOCOL or llm.protocol must specify a supported protocol")
	}
	cfg.DatabaseURL = os.Getenv("WEIBO_CHAT_DB_URL")
	if cfg.DatabaseURL == "" {
		var ok bool
		cfg.DatabaseURL, ok = selectedString(doc["databaseUrl"], defaultDatabaseURL)
		if !ok {
			return cfg, errors.New("invalid databaseUrl")
		}
	}
	cfg.Timezone = firstNonempty(trimJS(cfg.Timezone), defaultTimezone)
	if _, err := cfg.Location(); err != nil {
		return cfg, errors.New("invalid timezone")
	}
	cfg.ProfilesRootDir = firstNonempty(os.Getenv("WEIBO_PROFILES_DIR"), trimJS(cfg.ProfilesRootDir), "profiles")
	var ok bool
	if cfg.ProfileDir, ok = selectedString(doc["profileDir"], ".weibo-profile"); !ok {
		return cfg, errors.New("invalid profileDir")
	}
	if cfg.CaptureDir, ok = selectedString(doc["captureDir"], "captures"); !ok {
		return cfg, errors.New("invalid captureDir")
	}
	if cfg.ChatURL, ok = selectedString(doc["chatUrl"], "https://api.weibo.com/chat#/chat"); !ok {
		return cfg, errors.New("invalid chatUrl")
	}
	if _, err := whatwg.Parse(cfg.ChatURL); err != nil {
		return cfg, errors.New("invalid chatUrl")
	}
	var portText string
	cfg.WebPort, portText, err = listenPort(doc["webPort"])
	if err != nil {
		return cfg, err
	}
	public := firstNonempty(os.Getenv("WEIBOGROUP_PUBLIC_BASE_URL"), cfg.PublicBaseURL, "http://localhost:"+portText)
	cfg.PublicBaseURL, err = normalizePublicURL(public)
	if err != nil {
		return cfg, err
	}
	cfg.RedisURL, _ = doc["redisUrl"].(string)
	// ECMAScript trim includes BOM but excludes NEL. Keep the original
	// nonblank string, as loadConfig does, and never substitute REDIS_URL.
	if trimJS(cfg.RedisURL) == "" {
		cfg.RedisURL = ""
	}
	if trimJS(cfg.RedisChannel) == "" {
		cfg.RedisChannel = DefaultRedisChannel
	}
	registration := doc["registrationEnabled"]
	if v, ok := os.LookupEnv("REGISTRATION_ENABLED"); ok {
		registration = v
	}
	switch registration {
	case nil, true, 1, float64(1), "1", "true":
		cfg.RegistrationEnabled = true
	case false, 0, float64(0), "0", "false":
		cfg.RegistrationEnabled = false
	default:
		return cfg, errors.New("REGISTRATION_ENABLED must be one of true, false, 1, or 0")
	}
	if cfg.PollIntervalMS < 1000 || cfg.RealtimeConnectTimeoutMS < 1000 {
		return cfg, errors.New("invalid collector interval or timeout")
	}
	return cfg, nil
}

func applicationDocument(explicit string) (map[string]any, error) {
	for _, name := range append([]string{explicit}, configPaths[:]...) {
		if name == "" {
			continue
		}
		data, err := os.ReadFile(name)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, fmt.Errorf("read config: %w", err)
		}
		var doc map[string]any
		if strings.HasSuffix(name, ".json") {
			err = json.Unmarshal(data, &doc)
		} else {
			dec := yaml.NewDecoder(bytes.NewReader(data))
			var root yaml.Node
			err = dec.Decode(&root)
			if err == nil {
				var extra yaml.Node
				if dec.Decode(&extra) != io.EOF {
					return nil, errors.New("expected one YAML document")
				}
				doc, err = applicationYAML(&root, data)
			}
		}
		if err != nil || doc == nil {
			return nil, errors.New("invalid application configuration")
		}
		return doc, nil
	}
	return nil, errors.New("no application config file found")
}

func normalizePublicURL(value string) (string, error) {
	u, err := whatwg.Parse(trimJS(value))
	if err != nil || (u.Scheme() != "http" && u.Scheme() != "https") || u.Username() != "" || u.Password() != "" || u.Search() != "" || u.Hash() != "" {
		return "", errors.New("invalid publicBaseUrl")
	}
	if path := u.Pathname(); !strings.HasSuffix(path, "/") {
		u.SetPathname(path + "/")
	}
	return u.Href(false), nil
}
