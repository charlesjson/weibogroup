package workerconfig

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"unicode"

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
	// Decode only exact, published keys. encoding/json's struct lookup folds
	// case; go-yaml's direct int decoding silently truncates fractions.
	fields := map[string]any{
		"databaseUrl":              &cfg.DatabaseURL,
		"webPort":                  &cfg.WebPort,
		"chatUrl":                  &cfg.ChatURL,
		"profileDir":               &cfg.ProfileDir,
		"captureDir":               &cfg.CaptureDir,
		"pollIntervalMs":           &cfg.PollIntervalMS,
		"contactSyncIntervalMs":    &cfg.ContactSyncIntervalMS,
		"realtimeEnabled":          &cfg.RealtimeEnabled,
		"realtimeConnectTimeoutMs": &cfg.RealtimeConnectTimeoutMS,
		"historyScrollPages":       &cfg.HistoryScrollPages,
		"queryCount":               &cfg.QueryCount,
		"redisConnectTimeoutMs":    &cfg.RedisConnectTimeoutMS,
	}
	// The released loader ignores non-string values for these optional fields.
	cfg.Timezone, _ = doc["timezone"].(string)
	cfg.ProfilesRootDir, _ = doc["profilesRootDir"].(string)
	cfg.PublicBaseURL, _ = doc["publicBaseUrl"].(string)
	cfg.RedisChannel, _ = doc["redisChannel"].(string)
	for key, target := range fields {
		if value := doc[key]; value != nil {
			switch value.(type) {
			case map[string]any, []any, yamlBinary:
				return cfg, fmt.Errorf("invalid %s", key)
			}
			data, err := json.Marshal(value)
			if err != nil || json.Unmarshal(data, target) != nil {
				return cfg, fmt.Errorf("invalid %s", key)
			}
		}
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
	cfg.DatabaseURL = firstNonempty(os.Getenv("WEIBO_CHAT_DB_URL"), cfg.DatabaseURL, defaultDatabaseURL)
	cfg.Timezone = firstNonempty(strings.TrimSpace(cfg.Timezone), defaultTimezone)
	if _, err := cfg.Location(); err != nil {
		return cfg, errors.New("invalid timezone")
	}
	cfg.ProfilesRootDir = firstNonempty(os.Getenv("WEIBO_PROFILES_DIR"), strings.TrimSpace(cfg.ProfilesRootDir), "profiles")
	cfg.ProfileDir = firstNonempty(cfg.ProfileDir, ".weibo-profile")
	cfg.CaptureDir = firstNonempty(cfg.CaptureDir, "captures")
	cfg.ChatURL = firstNonempty(cfg.ChatURL, "https://api.weibo.com/chat#/chat")
	if _, err := whatwg.Parse(cfg.ChatURL); err != nil {
		return cfg, errors.New("invalid chatUrl")
	}
	if cfg.WebPort < 1 || cfg.WebPort > 65535 {
		return cfg, errors.New("invalid webPort")
	}
	public := firstNonempty(os.Getenv("WEIBOGROUP_PUBLIC_BASE_URL"), cfg.PublicBaseURL, fmt.Sprintf("http://localhost:%d", cfg.WebPort))
	cfg.PublicBaseURL, err = normalizePublicURL(public)
	if err != nil {
		return cfg, err
	}
	cfg.RedisURL, _ = doc["redisUrl"].(string)
	// ECMAScript trim includes BOM but excludes NEL. Keep the original
	// nonblank string, as loadConfig does, and never substitute REDIS_URL.
	if strings.TrimFunc(cfg.RedisURL, func(r rune) bool { return r == '\uFEFF' || (r != '\u0085' && unicode.IsSpace(r)) }) == "" {
		cfg.RedisURL = ""
	}
	if strings.TrimSpace(cfg.RedisChannel) == "" {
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
	if cfg.QueryCount < 1 || cfg.QueryCount > 50 {
		return cfg, errors.New("invalid queryCount")
	}
	if cfg.PollIntervalMS < 1000 || cfg.RealtimeConnectTimeoutMS < 1000 || cfg.ContactSyncIntervalMS < 60000 || cfg.ContactSyncIntervalMS > 86400000 {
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
	u, err := whatwg.Parse(strings.TrimSpace(value))
	if err != nil || (u.Scheme() != "http" && u.Scheme() != "https") || u.Username() != "" || u.Password() != "" || u.Search() != "" || u.Hash() != "" {
		return "", errors.New("invalid publicBaseUrl")
	}
	if path := u.Pathname(); !strings.HasSuffix(path, "/") {
		u.SetPathname(path + "/")
	}
	return u.Href(false), nil
}
