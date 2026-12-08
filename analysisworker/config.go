package main

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
)

//go:embed catalog.json
var catalogData []byte

type profile struct {
	BaseURL  string `json:"baseUrl" yaml:"baseUrl"`
	Model    string `json:"model" yaml:"model"`
	Protocol string `json:"protocol" yaml:"protocol"`
	APIKey   string `json:"apiKey,omitempty" yaml:"apiKey"`
}
type settings struct {
	Enabled     bool    `yaml:"enabled"`
	Provider    string  `yaml:"provider"`
	Profile     profile `yaml:",inline"`
	Effort      string  `yaml:"effort"`
	MaxMessages int     `yaml:"maxMessages"`
	MaxInput    int     `yaml:"maxInputCharacters"`
	MaxOutput   int     `yaml:"maxOutputTokens"`
	Requests    int     `yaml:"requestsPerWindow"`
	Window      int     `yaml:"rateLimitWindowSeconds"`
	Concurrent  int     `yaml:"maxConcurrentRequests"`
	Timeout     int     `yaml:"requestTimeoutMs"`
	MaxBytes    int     `yaml:"maxResponseBytes"`
	Queue       int     `yaml:"maxQueuedJobsPerUser"`
}

var catalog struct {
	Media   map[string]string
	Prompts map[string]string
	Presets map[string]struct {
		profile
		APIKeyEnv     string
		APIKeyAliases []string
	}
	Budgets map[string]struct{ MaxInputCharacters, MaxOutputTokens int }
}

func init() {
	if err := json.Unmarshal(catalogData, &catalog); err != nil {
		panic(err)
	}
}
func first(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

type environment struct {
	LLM      settings `yaml:"llm"`
	RedisURL string   `yaml:"redisUrl"`
	Semantic struct {
		Enabled            bool
		BaseURL            string `yaml:"baseUrl"`
		APIKey             string `yaml:"apiKey"`
		Model              string
		Dimensions         int     `yaml:"dimensions"`
		BatchSize          int     `yaml:"batchSize"`
		ReconcileLimit     int     `yaml:"reconcileLimit"`
		PollIntervalMs     int     `yaml:"pollIntervalMs"`
		RequestTimeoutMs   int     `yaml:"requestTimeoutMs"`
		MaxInputCharacters int     `yaml:"maxInputCharacters"`
		CandidateLimit     int     `yaml:"candidateLimit"`
		LexicalWeight      float64 `yaml:"lexicalWeight"`
		SemanticWeight     float64 `yaml:"semanticWeight"`
	} `yaml:"semanticSearch"`
}

func loadSettings() (environment, error) {
	cfg := environment{LLM: settings{MaxMessages: 2000, MaxInput: 1050000, MaxOutput: 384000, Requests: 10, Window: 60, Concurrent: 2, Timeout: 60000, MaxBytes: 2097152, Queue: 8}}
	path := os.Getenv("WEIBO_CHAT_CONFIG")
	if path == "" {
		for _, p := range []string{"config/config.yaml", "config.yaml"} {
			if _, err := os.Stat(p); err == nil {
				path = p
				break
			}
		}
	}
	env := os.Getenv
	if path != "" {
		b, err := os.ReadFile(path)
		if err != nil {
			return cfg, err
		}
		if yaml.Unmarshal(b, &cfg) != nil {
			return cfg, errors.New("invalid analysis configuration")
		}
		if os.Getenv("WEIBOGROUP_LAZYCAT_ANALYSIS") == "1" {
			b, err = os.ReadFile(filepath.Join(filepath.Dir(path), "runtime-env.json"))
			if err == nil {
				var saved map[string]any
				if json.Unmarshal(b, &saved) != nil {
					return cfg, errors.New("invalid imported environment")
				}
				env = func(k string) string {
					if v, ok := saved[k].(string); ok {
						return v
					}
					return os.Getenv(k)
				}
			} else if !os.IsNotExist(err) {
				return cfg, err
			}
		}
	}
	c := &cfg.LLM
	c.Provider = strings.ReplaceAll(first(env("LLM_PROVIDER"), c.Provider, "openai"), "opencode-go", "opencodego")
	p, ok := catalog.Presets[c.Provider]
	if !ok {
		return cfg, errors.New("unknown LLM provider")
	}
	c.Profile.BaseURL = first(env("LLM_BASE_URL"), c.Profile.BaseURL, p.BaseURL)
	c.Profile.Protocol = first(env("LLM_PROTOCOL"), c.Profile.Protocol, p.Protocol)
	c.Profile.Model = first(env("LLM_MODEL"), c.Profile.Model, p.Model)
	c.Profile.APIKey = first(env("LLM_API_KEY"), env(p.APIKeyEnv), c.Profile.APIKey)
	c.Effort = first(env("LLM_EFFORT"), c.Effort)
	if x := env("LLM_ENABLED"); x != "" {
		value, err := strconv.ParseBool(x)
		if err != nil {
			return cfg, errors.New("invalid LLM_ENABLED")
		}
		c.Enabled = value
	}
	for _, v := range []struct {
		name     string
		dst      *int
		min, max int
	}{{"MAX_MESSAGES", &c.MaxMessages, 1, 20000}, {"MAX_INPUT_CHARACTERS", &c.MaxInput, 1000, 1050000}, {"MAX_OUTPUT_TOKENS", &c.MaxOutput, 128, 384000}, {"REQUESTS_PER_WINDOW", &c.Requests, 1, 1000}, {"RATE_LIMIT_WINDOW_SECONDS", &c.Window, 1, 86400}, {"MAX_CONCURRENT_REQUESTS", &c.Concurrent, 1, 32}, {"REQUEST_TIMEOUT_MS", &c.Timeout, 1, 2147483647}, {"MAX_RESPONSE_BYTES", &c.MaxBytes, 1, 2147483647}, {"MAX_QUEUED_JOBS_PER_USER", &c.Queue, 1, 1000}} {
		if x := env("LLM_" + v.name); x != "" {
			n, err := strconv.Atoi(x)
			if err != nil {
				return cfg, fmt.Errorf("invalid LLM_%s", v.name)
			}
			*v.dst = n
		}
		if *v.dst < v.min || *v.dst > v.max {
			return cfg, fmt.Errorf("invalid LLM_%s", v.name)
		}
	}
	cfg.RedisURL = first(os.Getenv("REDIS_URL"), cfg.RedisURL)
	cfg.Semantic.BaseURL = first(env("EMBEDDING_BASE_URL"), cfg.Semantic.BaseURL, "https://api.openai.com/v1")
	cfg.Semantic.APIKey = first(env("EMBEDDING_API_KEY"), cfg.Semantic.APIKey)
	cfg.Semantic.Model = first(env("EMBEDDING_MODEL"), cfg.Semantic.Model, "text-embedding-3-small")
	if s := env("SEMANTIC_SEARCH_ENABLED"); s != "" {
		cfg.Semantic.Enabled = s == "true" || s == "1"
	}
	if cfg.Semantic.CandidateLimit == 0 {
		cfg.Semantic.CandidateLimit = 200
	}
	for _, sv := range []struct {
		envKey string
		dst    *int
		def    int
		min    int
		max    int
	}{
		{"EMBEDDING_DIMENSIONS", &cfg.Semantic.Dimensions, 1536, 1, 8192},
		{"EMBEDDING_BATCH_SIZE", &cfg.Semantic.BatchSize, 64, 1, 512},
		{"EMBEDDING_RECONCILE_LIMIT", &cfg.Semantic.ReconcileLimit, 1000, 1, 10000},
		{"EMBEDDING_POLL_INTERVAL_MS", &cfg.Semantic.PollIntervalMs, 5000, 500, 3600000},
		{"EMBEDDING_REQUEST_TIMEOUT_MS", &cfg.Semantic.RequestTimeoutMs, 30000, 1000, 300000},
		{"EMBEDDING_MAX_INPUT_CHARACTERS", &cfg.Semantic.MaxInputCharacters, 4000, 64, 32000},
	} {
		if raw := env(sv.envKey); raw != "" {
			if n, err := strconv.Atoi(raw); err == nil && n >= sv.min && n <= sv.max {
				*sv.dst = n
			}
		}
		if *sv.dst < sv.min || *sv.dst > sv.max {
			*sv.dst = sv.def
		}
	}
	return cfg, nil
}
func (c settings) seed(ctx context.Context, db *sql.DB) error {
	profiles := map[string]profile{}
	for key, p := range catalog.Presets {
		v := p.profile
		v.APIKey = os.Getenv(p.APIKeyEnv)
		for _, alias := range p.APIKeyAliases {
			v.APIKey = first(v.APIKey, os.Getenv(alias))
		}
		profiles[key] = v
	}
	profiles[c.Provider] = c.Profile
	raw, err := json.Marshal(profiles)
	if err != nil {
		return err
	}
	gdb, err := workerconfig.OpenGorm(db)
	if err != nil {
		return err
	}
	row := models.LLMSettings{
		ID:           1,
		Enabled:      bit(c.Enabled),
		Provider:     c.Provider,
		ProfilesJSON: string(raw),
		UpdatedAt:    time.Now().Unix(),
	}
	return gdb.WithContext(ctx).Clauses(clause.OnConflict{
		Columns:   []clause.Column{{Name: "id"}},
		DoNothing: true,
	}).Create(&row).Error
}
func bit(b bool) int {
	if b {
		return 1
	}
	return 0
}
func (w *worker) effective(ctx context.Context) (settings, error) {
	c := w.cfg.LLM
	gdb, err := w.orm()
	if err != nil {
		return c, err
	}
	var row struct {
		Enabled  bool   `gorm:"column:enabled"`
		Provider string `gorm:"column:provider"`
		BaseURL  string `gorm:"column:base_url"`
		Model    string `gorm:"column:model"`
		Protocol string `gorm:"column:protocol"`
		APIKey   string `gorm:"column:api_key"`
	}
	res := gdb.WithContext(ctx).Table("llm_settings AS l").
		Select("l.enabled = 1 AS enabled, coalesce(p.provider, l.provider) AS provider, coalesce(p.base_url, l.profiles_json->l.provider->>'baseUrl', '') AS base_url, coalesce(p.model, l.profiles_json->l.provider->>'model', '') AS model, coalesce(p.protocol, l.profiles_json->l.provider->>'protocol', '') AS protocol, coalesce(p.api_key, l.profiles_json->l.provider->>'apiKey', '') AS api_key").
		Joins("LEFT JOIN llm_saved_profiles AS p ON p.id = l.active_profile_id").
		Where("l.id = ?", 1).
		Limit(1).
		Scan(&row)
	if res.Error != nil {
		return c, res.Error
	}
	if res.RowsAffected == 0 {
		return c, sql.ErrNoRows
	}
	c.Enabled = row.Enabled
	c.Provider = row.Provider
	c.Profile.BaseURL = row.BaseURL
	c.Profile.Model = row.Model
	c.Profile.Protocol = row.Protocol
	c.Profile.APIKey = row.APIKey
	m := strings.ToLower(c.Profile.Model)
	if i := strings.LastIndex(m, "/"); i >= 0 {
		m = m[i+1:]
	}
	for _, key := range []string{"deepseek-v4-flash", "deepseek-v4-pro", "deepseek-v4", "gpt-4o-mini", "gpt-5.6-luna", "gpt-5.6-terra", "gpt-5.6-sol"} {
		if m == key || strings.HasPrefix(m, key+"-") {
			b := catalog.Budgets[key]
			c.MaxInput = b.MaxInputCharacters
			c.MaxOutput = b.MaxOutputTokens
			break
		}
	}
	return c, nil
}
