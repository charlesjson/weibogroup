package workerconfig

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"gopkg.in/yaml.v3"
	"io"
	"math"
	"net"
	"net/netip"
	"os"
	"path/filepath"
	"strconv"
	"strings"

	whatwg "github.com/nlnwa/whatwg-url/url"

	"weibogroup/internal/jsvalue"
)

type LLMProviderPreset struct {
	BaseURL       string
	Model         string
	Protocol      string
	APIKeyEnv     string
	APIKeyAliases []string
}

// LLMProviderPresets mirrors src/llm/config.ts LLM_PROVIDER_PRESETS.
var LLMProviderPresets = map[string]LLMProviderPreset{
	"openai": {
		BaseURL:   "https://api.openai.com/v1",
		Model:     "gpt-4o-mini",
		Protocol:  "responses",
		APIKeyEnv: "OPENAI_API_KEY",
	},
	"deepseek": {
		BaseURL:   "https://api.deepseek.com",
		Model:     "deepseek-v4-flash",
		Protocol:  "responses",
		APIKeyEnv: "DEEPSEEK_API_KEY",
	},
	"volcengine": {
		BaseURL:       "https://ark.cn-beijing.volces.com/api/coding/v3",
		Model:         "ark-code-latest",
		Protocol:      "chat-completions",
		APIKeyEnv:     "ARK_API_KEY",
		APIKeyAliases: []string{"VOLCENGINE_API_KEY"},
	},
	"opencodego": {
		BaseURL:   "https://opencode.ai/zen/go/v1",
		Model:     "deepseek-v4-flash",
		Protocol:  "chat-completions",
		APIKeyEnv: "OPENCODE_GO_API_KEY",
	},
	"custom": {
		BaseURL:   "https://api.openai.com/v1",
		Model:     "gpt-4o-mini",
		Protocol:  "chat-completions",
		APIKeyEnv: "LLM_API_KEY",
	},
}

// LLMConfig matches src/llm/config.ts LlmConfig.
type LLMConfig struct {
	Enabled                bool   `json:"enabled" yaml:"enabled"`
	Provider               string `json:"provider" yaml:"provider"`
	Protocol               string `json:"protocol" yaml:"protocol"`
	BaseURL                string `json:"baseUrl" yaml:"baseUrl"`
	APIKey                 string `json:"apiKey,omitempty" yaml:"apiKey"`
	Model                  string `json:"model" yaml:"model"`
	Effort                 string `json:"effort,omitempty" yaml:"effort"`
	MaxMessages            int    `json:"maxMessages" yaml:"maxMessages"`
	MaxInputCharacters     int    `json:"maxInputCharacters" yaml:"maxInputCharacters"`
	MaxOutputTokens        int    `json:"maxOutputTokens" yaml:"maxOutputTokens"`
	RequestsPerWindow      int    `json:"requestsPerWindow" yaml:"requestsPerWindow"`
	RateLimitWindowSeconds int    `json:"rateLimitWindowSeconds" yaml:"rateLimitWindowSeconds"`
	MaxConcurrentRequests  int    `json:"maxConcurrentRequests" yaml:"maxConcurrentRequests"`
	RequestTimeoutMS       int    `json:"requestTimeoutMs" yaml:"requestTimeoutMs"`
	MaxResponseBytes       int    `json:"maxResponseBytes" yaml:"maxResponseBytes"`
	MaxQueuedJobsPerUser   int    `json:"maxQueuedJobsPerUser" yaml:"maxQueuedJobsPerUser"`
}

// SemanticSearchConfig matches src/config.ts SemanticSearchConfig.
type SemanticSearchConfig struct {
	Enabled            bool    `json:"enabled" yaml:"enabled"`
	BaseURL            string  `json:"baseUrl" yaml:"baseUrl"`
	APIKey             string  `json:"apiKey,omitempty" yaml:"apiKey"`
	Model              string  `json:"model" yaml:"model"`
	Dimensions         int     `json:"dimensions" yaml:"dimensions"`
	BatchSize          int     `json:"batchSize" yaml:"batchSize"`
	PollIntervalMS     int     `json:"pollIntervalMs" yaml:"pollIntervalMs"`
	ReconcileLimit     int     `json:"reconcileLimit" yaml:"reconcileLimit"`
	CandidateLimit     int     `json:"candidateLimit" yaml:"candidateLimit"`
	RequestTimeoutMS   int     `json:"requestTimeoutMs" yaml:"requestTimeoutMs"`
	MaxInputCharacters int     `json:"maxInputCharacters" yaml:"maxInputCharacters"`
	LexicalWeight      float64 `json:"lexicalWeight" yaml:"lexicalWeight"`
	SemanticWeight     float64 `json:"semanticWeight" yaml:"semanticWeight"`
}

// WeiboRateLimitConfig configures account-level Weibo REST pacing.
type WeiboRateLimitConfig struct {
	Burst      int `json:"burst" yaml:"burst"`
	IntervalMS int `json:"intervalMs" yaml:"intervalMs"`
}

// Application is the shared configuration of the archive viewer and collector.
// Load continues to implement the distinct file/env/LazyCat rules of the three existing workers.
type Application struct {
	WebHost          string `json:"webHost" yaml:"webHost"`
	ViewerListenPort string `json:"-" yaml:"-"`
	// Only used to keep configured vector queries on their existing handler until 3d.
	ViewerSemanticEnabled bool   `json:"-" yaml:"-"`
	ViewerEmbeddingModel  string `json:"-" yaml:"-"`
	AnalysisSocket        string `json:"-" yaml:"-"`

	Config                   `yaml:",inline"`
	ChatURL                  string               `json:"chatUrl" yaml:"chatUrl"`
	ProfileDir               string               `json:"profileDir" yaml:"profileDir"`
	ProfilesRootDir          string               `json:"profilesRootDir" yaml:"profilesRootDir"`
	CaptureDir               string               `json:"captureDir" yaml:"captureDir"`
	PollIntervalMS           float64              `json:"pollIntervalMs" yaml:"pollIntervalMs"`
	ContactSyncIntervalMS    int                  `json:"contactSyncIntervalMs" yaml:"contactSyncIntervalMs"`
	RealtimeEnabled          bool                 `json:"realtimeEnabled" yaml:"realtimeEnabled"`
	RealtimeConnectTimeoutMS float64              `json:"realtimeConnectTimeoutMs" yaml:"realtimeConnectTimeoutMs"`
	HistoryScrollPages       float64              `json:"historyScrollPages" yaml:"historyScrollPages"`
	QueryCount               int                  `json:"queryCount" yaml:"queryCount"`
	GovernorMode             string               `json:"governorMode" yaml:"governorMode"`
	WeiboRateLimit           WeiboRateLimitConfig `json:"weiboRateLimit" yaml:"weiboRateLimit"`
	CatchupIntervalMSRange   [2]int               `json:"catchupIntervalMsRange" yaml:"catchupIntervalMsRange"`
	RedisURL                 string               `json:"redisUrl,omitempty" yaml:"redisUrl"`
	RedisChannel             string               `json:"redisChannel" yaml:"redisChannel"`
	RedisConnectTimeoutMS    float64              `json:"redisConnectTimeoutMs" yaml:"redisConnectTimeoutMs"`
	RegistrationEnabled      bool                 `json:"registrationEnabled" yaml:"-"`
	LLM                      LLMConfig            `json:"llm" yaml:"llm"`
	SemanticSearch           SemanticSearchConfig `json:"semanticSearch" yaml:"semanticSearch"`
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

// ViewerURL is the local browser and probe address. A wildcard is only valid
// for binding, and publicBaseUrl may point at an external reverse proxy.
func (cfg Application) ViewerURL() string {
	host := cfg.WebHost
	switch host {
	case "", "0.0.0.0":
		host = "127.0.0.1"
	case "::":
		host = "::1"
	}
	return "http://" + net.JoinHostPort(host, strconv.Itoa(cfg.WebPort)) + "/"
}

func listenHost(raw any) (string, error) {
	if raw == nil {
		return "127.0.0.1", nil
	}
	host, ok := raw.(string)
	host = strings.TrimSpace(host)
	if ok && (host == "" || strings.EqualFold(host, "localhost")) {
		return "127.0.0.1", nil
	}
	addr, err := netip.ParseAddr(host)
	if err != nil || addr.Zone() != "" || addr.IsMulticast() {
		return "", errors.New("invalid webHost: expected a local IP address or localhost")
	}
	return addr.Unmap().String(), nil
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

var ErrNoApplicationConfig = errors.New("no application config file found")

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
func parseBoolSetting(raw any, defaultValue bool, name string) (bool, error) {
	if raw == nil {
		return defaultValue, nil
	}
	switch raw {
	case true, 1, float64(1), "1", "true":
		return true, nil
	case false, 0, float64(0), "0", "false":
		return false, nil
	default:
		return false, fmt.Errorf("%s must be one of true, false, 1, or 0", name)
	}
}

func parseIntSetting(envKey string, doc map[string]any, field string, fallback, minVal, maxVal int, prefix string) (int, error) {
	val := fallback
	hasVal := false
	if doc != nil && doc[field] != nil {
		n, ok := jsvalue.Number(doc[field])
		if !ok || math.IsNaN(n) || math.IsInf(n, 0) || math.Trunc(n) != n {
			return 0, fmt.Errorf("%s.%s must be an integer from %d to %d", prefix, field, minVal, maxVal)
		}
		val = int(n)
		hasVal = true
	}
	if raw, ok := os.LookupEnv(envKey); ok && envKey != "" {
		n, okNum := jsvalue.Number(raw)
		if !okNum || math.IsNaN(n) || math.IsInf(n, 0) || math.Trunc(n) != n {
			return 0, fmt.Errorf("%s.%s must be an integer from %d to %d", prefix, field, minVal, maxVal)
		}
		val = int(n)
		hasVal = true
	}
	if hasVal && (val < minVal || val > maxVal) {
		return 0, fmt.Errorf("%s.%s must be an integer from %d to %d, got %d", prefix, field, minVal, maxVal, val)
	}
	return val, nil
}

func parseFloatSetting(doc map[string]any, field string, fallback float64) (float64, error) {
	if doc == nil || doc[field] == nil {
		return fallback, nil
	}
	n, ok := jsvalue.Number(doc[field])
	if !ok || math.IsNaN(n) || math.IsInf(n, 0) {
		return 0, fmt.Errorf("invalid %s", field)
	}
	return n, nil
}

func validateHTTPURL(raw string, label string) error {
	u, err := whatwg.Parse(raw)
	if err != nil || (u.Scheme() != "http" && u.Scheme() != "https") || u.Host() == "" {
		return fmt.Errorf("%s must be an HTTP(S) URL", label)
	}
	return nil
}

func decodeLLMConfig(llm map[string]any) (LLMConfig, error) {
	providerRaw, hasFileProvider := llm["provider"].(string)
	providerSet := llm["provider"] != nil
	if v, ok := os.LookupEnv("LLM_PROVIDER"); ok {
		providerRaw = v
		providerSet = true
	} else if !hasFileProvider && !providerSet {
		providerRaw = "openai"
	}
	provider := strings.ToLower(jsvalue.Trim(providerRaw))
	if provider == "opencode-go" {
		provider = "opencodego"
	}
	preset, ok := LLMProviderPresets[provider]
	if !ok {
		return LLMConfig{}, fmt.Errorf("LLM_PROVIDER must be one of openai, deepseek, volcengine, opencodego, or custom; got %q", providerRaw)
	}
	protocol, _ := llm["protocol"].(string)
	if v, ok := os.LookupEnv("LLM_PROTOCOL"); ok {
		protocol = v
	}
	switch protocol {
	case "responses", "chat-completions", "anthropic-messages":
	default:
		return LLMConfig{}, errors.New("LLM_PROTOCOL or llm.protocol must specify a supported protocol")
	}
	enabledRaw := llm["enabled"]
	if v, ok := os.LookupEnv("LLM_ENABLED"); ok {
		enabledRaw = v
	}
	enabled, err := parseBoolSetting(enabledRaw, false, "LLM_ENABLED")
	if err != nil {
		return LLMConfig{}, err
	}
	effortRaw := ""
	if llm["effort"] != nil {
		effortRaw = fmt.Sprint(llm["effort"])
	}
	if v, ok := os.LookupEnv("LLM_EFFORT"); ok {
		effortRaw = v
	}
	effort := strings.ToLower(jsvalue.Trim(effortRaw))
	if effort != "" && effort != "low" && effort != "medium" && effort != "high" {
		return LLMConfig{}, fmt.Errorf("LLM_EFFORT must be one of low, medium, or high; got %q", effortRaw)
	}
	fileBaseURL, _ := llm["baseUrl"].(string)
	baseURL := firstNonempty(os.Getenv("LLM_BASE_URL"), jsvalue.Trim(fileBaseURL), preset.BaseURL)
	if err := validateHTTPURL(baseURL, "llm.baseUrl"); err != nil {
		return LLMConfig{}, err
	}
	fileModel, _ := llm["model"].(string)
	model := jsvalue.Trim(firstNonempty(os.Getenv("LLM_MODEL"), fileModel, preset.Model))
	if model == "" {
		return LLMConfig{}, errors.New("llm.model must not be blank")
	}
	presetAPIKey := jsvalue.Trim(os.Getenv(preset.APIKeyEnv))
	for _, alias := range preset.APIKeyAliases {
		if presetAPIKey != "" {
			break
		}
		presetAPIKey = jsvalue.Trim(os.Getenv(alias))
	}
	fileAPIKey, _ := llm["apiKey"].(string)
	apiKey := jsvalue.Trim(firstNonempty(os.Getenv("LLM_API_KEY"), presetAPIKey, fileAPIKey))
	out := LLMConfig{
		Enabled:  enabled,
		Provider: provider,
		Protocol: protocol,
		BaseURL:  baseURL,
		APIKey:   apiKey,
		Model:    model,
		Effort:   effort,
	}
	for _, spec := range []struct {
		envKey, field       string
		dst                 *int
		def, minVal, maxVal int
	}{
		{"LLM_MAX_MESSAGES", "maxMessages", &out.MaxMessages, 2000, 1, 20000},
		{"LLM_MAX_INPUT_CHARACTERS", "maxInputCharacters", &out.MaxInputCharacters, 1050000, 1000, 1050000},
		{"LLM_MAX_OUTPUT_TOKENS", "maxOutputTokens", &out.MaxOutputTokens, 384000, 128, 384000},
		{"LLM_REQUESTS_PER_WINDOW", "requestsPerWindow", &out.RequestsPerWindow, 10, 1, 1000},
		{"LLM_RATE_LIMIT_WINDOW_SECONDS", "rateLimitWindowSeconds", &out.RateLimitWindowSeconds, 60, 1, 86400},
		{"LLM_MAX_CONCURRENT_REQUESTS", "maxConcurrentRequests", &out.MaxConcurrentRequests, 4, 1, 32},
		{"LLM_REQUEST_TIMEOUT_MS", "requestTimeoutMs", &out.RequestTimeoutMS, 600000, 1000, 3600000},
		{"LLM_MAX_RESPONSE_BYTES", "maxResponseBytes", &out.MaxResponseBytes, 64 * 1024 * 1024, 64 * 1024, 512 * 1024 * 1024},
		{"LLM_MAX_QUEUED_JOBS_PER_USER", "maxQueuedJobsPerUser", &out.MaxQueuedJobsPerUser, 32, 1, 128},
	} {
		*spec.dst, err = parseIntSetting(spec.envKey, llm, spec.field, spec.def, spec.minVal, spec.maxVal, "llm")
		if err != nil {
			return LLMConfig{}, err
		}
	}
	return out, nil
}

func decodeSemanticSearchConfig(semantic map[string]any) (SemanticSearchConfig, error) {
	enabledRaw := semantic["enabled"]
	if env, ok := os.LookupEnv("SEMANTIC_SEARCH_ENABLED"); ok {
		enabledRaw = env
	}
	enabled, err := parseBoolSetting(enabledRaw, false, "SEMANTIC_SEARCH_ENABLED")
	if err != nil {
		return SemanticSearchConfig{}, err
	}
	fileBaseURL, _ := semantic["baseUrl"].(string)
	baseURL := jsvalue.Trim(firstNonempty(os.Getenv("EMBEDDING_BASE_URL"), fileBaseURL, "https://api.openai.com/v1"))
	if err := validateHTTPURL(baseURL, "semanticSearch.baseUrl"); err != nil {
		return SemanticSearchConfig{}, err
	}
	fileAPIKey, _ := semantic["apiKey"].(string)
	apiKey := jsvalue.Trim(firstNonempty(os.Getenv("EMBEDDING_API_KEY"), fileAPIKey))
	fileModel, _ := semantic["model"].(string)
	model := jsvalue.Trim(firstNonempty(os.Getenv("EMBEDDING_MODEL"), fileModel, "text-embedding-3-small"))
	if model == "" {
		return SemanticSearchConfig{}, errors.New("semanticSearch.model must not be blank")
	}
	out := SemanticSearchConfig{
		Enabled:    enabled,
		BaseURL:    baseURL,
		APIKey:     apiKey,
		Model:      model,
		Dimensions: 1536,
	}
	for _, spec := range []struct {
		field               string
		dst                 *int
		def, minVal, maxVal int
	}{
		{"batchSize", &out.BatchSize, 64, 1, 256},
		{"pollIntervalMs", &out.PollIntervalMS, 5000, 1000, 3600000},
		{"reconcileLimit", &out.ReconcileLimit, 1000, 1, 100000},
		{"candidateLimit", &out.CandidateLimit, 200, 20, 1000},
		{"requestTimeoutMs", &out.RequestTimeoutMS, 30000, 1000, 30000},
		{"maxInputCharacters", &out.MaxInputCharacters, 6000, 100, 100000},
	} {
		*spec.dst, err = parseIntSetting("", semantic, spec.field, spec.def, spec.minVal, spec.maxVal, "semanticSearch")
		if err != nil {
			return SemanticSearchConfig{}, err
		}
	}
	if out.ReconcileLimit < out.BatchSize {
		return SemanticSearchConfig{}, errors.New("semanticSearch.reconcileLimit must be greater than or equal to semanticSearch.batchSize")
	}
	out.LexicalWeight, err = parseFloatSetting(semantic, "lexicalWeight", 0.45)
	if err != nil {
		return SemanticSearchConfig{}, err
	}
	out.SemanticWeight, err = parseFloatSetting(semantic, "semanticWeight", 0.55)
	if err != nil {
		return SemanticSearchConfig{}, err
	}
	if out.LexicalWeight < 0 || out.SemanticWeight < 0 || out.LexicalWeight+out.SemanticWeight <= 0 {
		return SemanticSearchConfig{}, errors.New("semanticSearch lexicalWeight and semanticWeight must be finite non-negative values with a positive sum")
	}
	return out, nil
}

func decodeApplication(doc map[string]any, viewer bool) (Application, error) {
	var err error
	cfg := Application{
		AnalysisSocket:           jsvalue.Trim(os.Getenv("AI_ANALYSIS_SOCKET")),
		Config:                   Config{WebPort: 8787},
		PollIntervalMS:           15000,
		ContactSyncIntervalMS:    900000,
		RealtimeEnabled:          true,
		RealtimeConnectTimeoutMS: 30000,
		HistoryScrollPages:       30,
		QueryCount:               20,
		GovernorMode:             "enforce",
		WeiboRateLimit:           WeiboRateLimitConfig{Burst: 3, IntervalMS: 2000},
		CatchupIntervalMSRange:   [2]int{3000, 8000},
		RedisConnectTimeoutMS:    2000,
		RegistrationEnabled:      true,
	}
	if mode, _ := doc["governorMode"].(string); mode == "observe" {
		cfg.GovernorMode = "observe"
	}
	if rl, ok := doc["weiboRateLimit"].(map[string]any); ok {
		if b, okB := jsvalue.Number(rl["burst"]); okB && !math.IsNaN(b) {
			cfg.WeiboRateLimit.Burst = int(b)
		}
		if iv, okI := jsvalue.Number(rl["intervalMs"]); okI && !math.IsNaN(iv) {
			cfg.WeiboRateLimit.IntervalMS = int(iv)
		}
	}
	if cfg.WeiboRateLimit.Burst < 1 {
		return cfg, fmt.Errorf("weiboRateLimit.burst must be >= 1, got %d", cfg.WeiboRateLimit.Burst)
	}
	if cfg.WeiboRateLimit.IntervalMS < 100 {
		return cfg, fmt.Errorf("weiboRateLimit.intervalMs must be >= 100, got %d", cfg.WeiboRateLimit.IntervalMS)
	}
	if rng, ok := doc["catchupIntervalMsRange"].([]any); ok && len(rng) == 2 {
		lo, ok0 := jsvalue.Number(rng[0])
		hi, ok1 := jsvalue.Number(rng[1])
		if !ok0 || !ok1 || math.IsNaN(lo) || math.IsNaN(hi) || lo < 0 || hi < lo {
			return cfg, errors.New("catchupIntervalMsRange must be [min,max] with 0 <= min <= max")
		}
		cfg.CatchupIntervalMSRange = [2]int{int(lo), int(hi)}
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
	cfg.LLM, err = decodeLLMConfig(llm)
	if err != nil {
		return cfg, err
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
	cfg.WebHost, err = listenHost(doc["webHost"])
	if err != nil {
		return cfg, err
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
	semantic, _ := doc["semanticSearch"].(map[string]any)
	cfg.SemanticSearch, err = decodeSemanticSearchConfig(semantic)
	if err != nil {
		return cfg, err
	}
	if viewer {
		cfg.ViewerSemanticEnabled = cfg.SemanticSearch.Enabled
		cfg.ViewerEmbeddingModel = cfg.SemanticSearch.Model
	}
	registration := doc["registrationEnabled"]
	if v, ok := os.LookupEnv("REGISTRATION_ENABLED"); ok {
		registration = v
	}
	cfg.RegistrationEnabled, err = parseBoolSetting(registration, true, "REGISTRATION_ENABLED")
	if err != nil {
		return cfg, err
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
	return nil, "", nil, ErrNoApplicationConfig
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
