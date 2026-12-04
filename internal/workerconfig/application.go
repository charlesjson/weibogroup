package workerconfig

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"gopkg.in/yaml.v3"
	"io"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	whatwg "github.com/nlnwa/whatwg-url/url"

	"weibogroup/internal/jsvalue"
)

// Application is the shared configuration of the archive viewer and collector.
// Load continues to implement the distinct file/env/LazyCat rules of the three existing workers.
type Application struct {
	ViewerListenPort string `json:"-" yaml:"-"`
	// Only used to keep configured vector queries on their existing handler until 3d.
	ViewerSemanticEnabled bool   `json:"-" yaml:"-"`
	ViewerEmbeddingModel  string `json:"-" yaml:"-"`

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

// Keep the source spelling separately: the default public URL interpolates it
// before Node converts the listener port.
func listenPort(raw any, deferFraction bool) (int, string, error) {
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
	n, ok := jsvalue.Number(raw)
	if !ok || n < 1 || n > 65535 {
		return 0, "", errors.New("invalid webPort")
	}
	if math.Trunc(n) != n {
		if deferFraction {
			return 0, text, nil
		}
		return 0, "", errors.New("invalid webPort")
	}
	return int(n), text, nil
}

// LoadApplication uses the explicit path (or WEIBO_CHAT_CONFIG), then the same
// relative fallback paths as the released TS entry points. Paths in the file
// remain relative to the process working directory.
func LoadApplication(path string) (Application, error) {
	return loadApplication(path, false)
}

// LoadViewer preserves the deployed startup sequence: a fractional TCP port
// with an explicit valid public URL fails at listen time, after migration.
func LoadViewer(path string) (Application, error) { return loadApplication(path, true) }

func loadApplication(path string, viewer bool) (Application, error) {
	doc, err := applicationDocument(firstNonempty(path, os.Getenv("WEIBO_CHAT_CONFIG")))
	if err != nil {
		return Application{}, err
	}
	return decodeApplication(doc, viewer)
}

// Snapshot and validate one observed document; do not re-read a mutable mount.
func CaptureViewerDocument(path string) (Application, json.RawMessage, string, error) {
	doc, name, raw, err := applicationDocumentSnapshot(firstNonempty(path, os.Getenv("WEIBO_CHAT_CONFIG")))
	if err != nil {
		return Application{}, nil, "", err
	}
	cfg, err := decodeApplication(doc, true)
	if err != nil {
		return cfg, nil, "", err
	}
	absolute, _ := filepath.Abs(name)
	return cfg, raw, absolute, nil
}
func decodeApplication(doc map[string]any, viewer bool) (Application, error) {
	var err error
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
			n, ok := jsvalue.Number(value)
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
	cfg.Timezone = firstNonempty(jsvalue.Trim(cfg.Timezone), defaultTimezone)
	if _, err := cfg.Location(); err != nil {
		return cfg, errors.New("invalid timezone")
	}
	cfg.ProfilesRootDir = firstNonempty(os.Getenv("WEIBO_PROFILES_DIR"), jsvalue.Trim(cfg.ProfilesRootDir), "profiles")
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
	cfg.WebPort, portText, err = listenPort(doc["webPort"], viewer)
	if err != nil {
		return cfg, err
	}
	if viewer {
		cfg.ViewerListenPort = strconv.Itoa(cfg.WebPort)
		if cfg.WebPort == 0 {
			cfg.ViewerListenPort = portText
		}
	}
	public := firstNonempty(os.Getenv("WEIBOGROUP_PUBLIC_BASE_URL"), cfg.PublicBaseURL, "http://localhost:"+portText)
	cfg.PublicBaseURL, err = normalizePublicURL(public)
	if err != nil {
		return cfg, err
	}
	cfg.RedisURL, _ = doc["redisUrl"].(string)
	// ECMAScript trim includes BOM but excludes NEL. Keep the original
	// nonblank string, as loadConfig does, and never substitute REDIS_URL.
	if jsvalue.Trim(cfg.RedisURL) == "" {
		cfg.RedisURL = ""
	}
	if jsvalue.Trim(cfg.RedisChannel) == "" {
		cfg.RedisChannel = DefaultRedisChannel
	}
	if viewer {
		semantic, _ := doc["semanticSearch"].(map[string]any)
		enabled := semantic["enabled"]
		if env, ok := os.LookupEnv("SEMANTIC_SEARCH_ENABLED"); ok {
			enabled = env
		}
		switch enabled {
		case true, float64(1), "true", "1":
			cfg.ViewerSemanticEnabled = true
		case nil, false, float64(0), "0", "false":
		default:
			return cfg, errors.New("SEMANTIC_SEARCH_ENABLED must be one of true, false, 1, or 0")
		}
		model, _ := semantic["model"].(string)
		cfg.ViewerEmbeddingModel = jsvalue.Trim(firstNonempty(os.Getenv("EMBEDDING_MODEL"), model, "text-embedding-3-small"))
		if cfg.ViewerEmbeddingModel == "" {
			return cfg, errors.New("semanticSearch.model must not be blank")
		}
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
	doc, _, _, err := applicationDocumentSnapshot(explicit)
	return doc, err
}
func applicationDocumentSnapshot(explicit string) (map[string]any, string, []byte, error) {
	for _, name := range append([]string{explicit}, configPaths[:]...) {
		if name == "" {
			continue
		}
		data, err := os.ReadFile(name)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, "", nil, fmt.Errorf("read config: %w", err)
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
					return nil, "", nil, errors.New("expected one YAML document")
				}
				doc, err = applicationYAML(&root, data)
			}
		}
		if err != nil || doc == nil {
			return nil, "", nil, errors.New("invalid application configuration")
		}
		return doc, name, data, nil
	}
	return nil, "", nil, errors.New("no application config file found")
}

func normalizePublicURL(value string) (string, error) {
	u, err := whatwg.Parse(jsvalue.Trim(value))
	if err != nil || (u.Scheme() != "http" && u.Scheme() != "https") || u.Username() != "" || u.Password() != "" || u.Search() != "" || u.Hash() != "" {
		return "", errors.New("invalid publicBaseUrl")
	}
	if path := u.Pathname(); !strings.HasSuffix(path, "/") {
		u.SetPathname(path + "/")
	}
	return u.Href(false), nil
}
