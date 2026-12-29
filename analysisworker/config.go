package main

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
	pb "weibogroup/rpc"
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
	Enabled           bool     `yaml:"enabled"`
	Provider          string   `yaml:"provider"`
	TemplateID        string   `yaml:"-"`
	ProfileID         string   `yaml:"-"`
	Profile           profile  `yaml:",inline"`
	Effort            string   `yaml:"effort"`
	ReasoningWireMode string   `yaml:"-"`
	SupportsReasoning bool     `yaml:"-"`
	Temperature       *float64 `yaml:"-"`
	MaxTokensOverride *int     `yaml:"-"`
	MaxMessages       int      `yaml:"maxMessages"`
	MaxInput          int      `yaml:"maxInputCharacters"`
	MaxOutput         int      `yaml:"maxOutputTokens"`
	Requests          int      `yaml:"requestsPerWindow"`
	Window            int      `yaml:"rateLimitWindowSeconds"`
	Concurrent        int      `yaml:"maxConcurrentRequests"`
	Timeout           int      `yaml:"requestTimeoutMs"`
	MaxBytes          int      `yaml:"maxResponseBytes"`
	Queue             int      `yaml:"maxQueuedJobsPerUser"`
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
	cfg := environment{LLM: settings{MaxMessages: 2000, MaxInput: 1050000, MaxOutput: 384000, Requests: 10, Window: 60, Concurrent: 4, Timeout: 600000, MaxBytes: 64 * 1024 * 1024, Queue: 32}}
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
	if p, ok := catalog.Presets[c.Provider]; ok {
		c.Profile.BaseURL = first(env("LLM_BASE_URL"), c.Profile.BaseURL, p.BaseURL)
		c.Profile.Protocol = first(env("LLM_PROTOCOL"), c.Profile.Protocol, p.Protocol)
		c.Profile.Model = first(env("LLM_MODEL"), c.Profile.Model, p.Model)
		c.Profile.APIKey = first(env("LLM_API_KEY"), env(p.APIKeyEnv), c.Profile.APIKey)
	} else if tpl, ok := workerconfig.FindLLMProviderTemplate(c.Provider); ok {
		defModel := ""
		if len(tpl.DefaultModels) > 0 {
			defModel = tpl.DefaultModels[0].ID
		}
		c.Profile.BaseURL = first(env("LLM_BASE_URL"), c.Profile.BaseURL, tpl.BaseURL)
		c.Profile.Protocol = first(env("LLM_PROTOCOL"), c.Profile.Protocol, tpl.Protocol)
		c.Profile.Model = first(env("LLM_MODEL"), c.Profile.Model, defModel)
		c.Profile.APIKey = first(env("LLM_API_KEY"), c.Profile.APIKey)
	} else {
		return cfg, errors.New("unknown LLM provider")
	}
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
func requiresAPIKey(provider, templateID string) bool {
	if strings.TrimSpace(templateID) != "" {
		if tpl, ok := workerconfig.FindLLMProviderTemplate(templateID); ok {
			return tpl.APIKeyRequired
		}
	}
	if tpl, ok := workerconfig.FindLLMProviderTemplate(provider); ok {
		return tpl.APIKeyRequired
	}
	return true
}

func isValidProtocol(protocol string) bool {
	switch protocol {
	case "chat-completions", "responses", "anthropic-messages":
		return true
	default:
		return false
	}
}

func parseSavedModelsJSON(raw []byte, provider, primaryModel, protocol string) []workerconfig.LLMModelConfig {
	var parsed []workerconfig.LLMModelConfig
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &parsed)
	}
	out := make([]workerconfig.LLMModelConfig, 0, len(parsed))
	seen := map[string]bool{}
	for _, m := range parsed {
		id := strings.TrimSpace(m.ID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		m.ID = id
		if !isValidProtocol(m.Protocol) {
			m.Protocol = protocol
		}
		out = append(out, m)
	}
	if len(out) == 0 && strings.TrimSpace(primaryModel) != "" {
		m := workerconfig.InferModelCapabilities(provider, primaryModel, protocol)
		m.Enabled = true
		if !isValidProtocol(m.Protocol) {
			m.Protocol = protocol
		}
		out = append(out, m)
	}
	return out
}

func parseJobParamsJSON(raw string) (*workerconfig.LLMJobParams, string, error) {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || trimmed == "null" {
		return nil, "", nil
	}
	var objMap map[string]any
	if err := json.Unmarshal([]byte(trimmed), &objMap); err != nil || objMap == nil {
		return nil, "", errors.New("params must be a valid JSON object")
	}
	var params workerconfig.LLMJobParams
	for k, v := range objMap {
		if v == nil {
			continue
		}
		switch k {
		case "temperature":
			f, ok := v.(float64)
			if !ok || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 || f > 2 {
				return nil, "", errors.New("params.temperature must be between 0 and 2")
			}
			params.Temperature = &f
		case "maxTokens":
			f, ok := v.(float64)
			if !ok || math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f || f < 128 || f > 384000 {
				return nil, "", errors.New("params.maxTokens must be an integer between 128 and 384000")
			}
			iv := int(f)
			params.MaxTokens = &iv
		default:
			return nil, "", fmt.Errorf("unsupported params field %q", k)
		}
	}
	if params.Temperature == nil && params.MaxTokens == nil {
		return nil, "", nil
	}
	encoded, err := json.Marshal(params)
	if err != nil {
		return nil, "", err
	}
	return &params, string(encoded), nil
}

func applyModelBudgets(c *settings) {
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
}

func applyResolvedModelConfig(c *settings, modelCfg workerconfig.LLMModelConfig, requestedEffort string) *pb.SubmitReply {
	if strings.TrimSpace(modelCfg.ID) != "" {
		c.Profile.Model = strings.TrimSpace(modelCfg.ID)
	}
	if isValidProtocol(modelCfg.Protocol) {
		c.Profile.Protocol = modelCfg.Protocol
	}
	c.SupportsReasoning = modelCfg.SupportsReasoning
	c.ReasoningWireMode = modelCfg.ReasoningWireMode
	if !workerconfig.IsValidReasoningWireMode(c.ReasoningWireMode) {
		if c.SupportsReasoning {
			if c.Profile.Protocol == "anthropic-messages" {
				c.ReasoningWireMode = "anthropic_thinking"
			} else {
				c.ReasoningWireMode = "openai_effort"
			}
		} else {
			c.ReasoningWireMode = "none"
		}
	}
	effort := strings.TrimSpace(requestedEffort)
	if effort != "" {
		if !workerconfig.IsValidReasoningEffort(effort) {
			return reject(400, "INVALID_ANALYSIS_REQUEST", "reasoningEffort must be one of off, minimal, low, medium, high, or max")
		}
		c.Effort = effort
	} else if c.SupportsReasoning && workerconfig.IsValidReasoningEffort(modelCfg.DefaultReasoningEffort) {
		c.Effort = modelCfg.DefaultReasoningEffort
	} else if !c.SupportsReasoning && c.Profile.Protocol != "responses" {
		c.Effort = ""
	}
	return nil
}

func (w *worker) effective(ctx context.Context) (settings, error) {
	c := w.cfg.LLM
	gdb, err := w.orm()
	if err != nil {
		return c, err
	}
	var row struct {
		Enabled    bool    `gorm:"column:enabled"`
		ProfileID  *string `gorm:"column:profile_id"`
		TemplateID *string `gorm:"column:template_id"`
		Provider   string  `gorm:"column:provider"`
		BaseURL    string  `gorm:"column:base_url"`
		Model      string  `gorm:"column:model"`
		Protocol   string  `gorm:"column:protocol"`
		APIKey     string  `gorm:"column:api_key"`
		ModelsJSON []byte  `gorm:"column:models_json"`
	}
	res := gdb.WithContext(ctx).Table("llm_settings AS l").
		Select("l.enabled = 1 AS enabled, p.id AS profile_id, p.template_id AS template_id, coalesce(p.provider, l.provider) AS provider, coalesce(p.base_url, l.profiles_json->l.provider->>'baseUrl', '') AS base_url, coalesce(p.model, l.profiles_json->l.provider->>'model', '') AS model, coalesce(p.protocol, l.profiles_json->l.provider->>'protocol', '') AS protocol, coalesce(p.api_key, l.profiles_json->l.provider->>'apiKey', '') AS api_key, p.models_json AS models_json").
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
	c.ProfileID = derefStr(row.ProfileID)
	c.TemplateID = derefStr(row.TemplateID)
	c.Provider = row.Provider
	c.Profile.BaseURL = row.BaseURL
	c.Profile.Model = row.Model
	c.Profile.Protocol = row.Protocol
	c.Profile.APIKey = row.APIKey

	modelsList := parseSavedModelsJSON(row.ModelsJSON, c.Provider, c.Profile.Model, c.Profile.Protocol)
	modelCfg := workerconfig.InferModelCapabilities(c.Provider, c.Profile.Model, c.Profile.Protocol)
	for _, m := range modelsList {
		if m.ID == c.Profile.Model {
			modelCfg = m
			break
		}
	}
	_ = applyResolvedModelConfig(&c, modelCfg, "")
	applyModelBudgets(&c)
	return c, nil
}

func (w *worker) effectiveForJob(ctx context.Context, profileID, modelOverride, reasoningEffort string, params *workerconfig.LLMJobParams) (settings, *pb.SubmitReply, error) {
	c := w.cfg.LLM
	gdb, err := w.orm()
	if err != nil {
		return c, nil, err
	}
	var baseRow struct {
		Enabled         bool    `gorm:"column:enabled"`
		ActiveProfileID *string `gorm:"column:active_profile_id"`
		Provider        string  `gorm:"column:provider"`
		BaseURL         string  `gorm:"column:base_url"`
		Model           string  `gorm:"column:model"`
		Protocol        string  `gorm:"column:protocol"`
		APIKey          string  `gorm:"column:api_key"`
	}
	res := gdb.WithContext(ctx).Table("llm_settings AS l").
		Select("l.enabled = 1 AS enabled, l.active_profile_id AS active_profile_id, l.provider AS provider, coalesce(l.profiles_json->l.provider->>'baseUrl', '') AS base_url, coalesce(l.profiles_json->l.provider->>'model', '') AS model, coalesce(l.profiles_json->l.provider->>'protocol', '') AS protocol, coalesce(l.profiles_json->l.provider->>'apiKey', '') AS api_key").
		Where("l.id = ?", 1).
		Limit(1).
		Scan(&baseRow)
	if res.Error != nil {
		return c, nil, res.Error
	}
	if res.RowsAffected == 0 {
		return c, nil, sql.ErrNoRows
	}
	c.Enabled = baseRow.Enabled
	if !c.Enabled {
		return c, reject(503, "LLM_DISABLED", "LLM analysis is not enabled"), nil
	}

	reqProfileID := strings.TrimSpace(profileID)
	if reqProfileID == "default" {
		reqProfileID = ""
	}
	reqModel := strings.TrimSpace(modelOverride)

	var modelCfg workerconfig.LLMModelConfig
	if reqProfileID != "" {
		var saved models.LLMSavedProfile
		err := gdb.WithContext(ctx).Where("id = ?", reqProfileID).Take(&saved).Error
		if errors.Is(err, gorm.ErrRecordNotFound) {
			return c, reject(400, "INVALID_LLM_PROFILE", "The selected LLM profile was not found"), nil
		}
		if err != nil {
			return c, nil, err
		}
		if saved.Enabled == 0 {
			return c, reject(400, "LLM_PROFILE_DISABLED", "The selected LLM profile is disabled"), nil
		}
		c.ProfileID = saved.ID
		c.TemplateID = derefStr(saved.TemplateID)
		c.Provider = saved.Provider
		c.Profile = profile{
			BaseURL:  saved.BaseURL,
			Model:    saved.Model,
			Protocol: saved.Protocol,
			APIKey:   saved.APIKey,
		}
		modelsList := parseSavedModelsJSON(saved.ModelsJSON, saved.Provider, saved.Model, saved.Protocol)
		targetModel := saved.Model
		if reqModel != "" {
			targetModel = reqModel
		}
		found := false
		for _, m := range modelsList {
			if m.ID == targetModel {
				if !m.Enabled {
					return c, reject(400, "INVALID_LLM_MODEL", "The selected model is disabled on this profile"), nil
				}
				modelCfg = m
				found = true
				break
			}
		}
		if !found {
			if reqModel != "" && reqModel != saved.Model {
				return c, reject(400, "INVALID_LLM_MODEL", "The selected model is not configured on this profile"), nil
			}
			modelCfg = workerconfig.InferModelCapabilities(saved.Provider, targetModel, saved.Protocol)
			modelCfg.Enabled = true
		}
	} else if baseRow.ActiveProfileID != nil && *baseRow.ActiveProfileID != "" {
		var saved models.LLMSavedProfile
		err := gdb.WithContext(ctx).Where("id = ?", *baseRow.ActiveProfileID).Take(&saved).Error
		if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
			return c, nil, err
		}
		if err == nil {
			if saved.Enabled == 0 {
				return c, reject(400, "LLM_PROFILE_DISABLED", "The active LLM profile is disabled"), nil
			}
			c.ProfileID = saved.ID
			c.TemplateID = derefStr(saved.TemplateID)
			c.Provider = saved.Provider
			c.Profile = profile{
				BaseURL:  saved.BaseURL,
				Model:    saved.Model,
				Protocol: saved.Protocol,
				APIKey:   saved.APIKey,
			}
			modelsList := parseSavedModelsJSON(saved.ModelsJSON, saved.Provider, saved.Model, saved.Protocol)
			targetModel := saved.Model
			if reqModel != "" {
				targetModel = reqModel
			}
			found := false
			for _, m := range modelsList {
				if m.ID == targetModel {
					if !m.Enabled && reqModel != "" {
						return c, reject(400, "INVALID_LLM_MODEL", "The selected model is disabled on this profile"), nil
					}
					modelCfg = m
					found = true
					break
				}
			}
			if !found {
				modelCfg = workerconfig.InferModelCapabilities(saved.Provider, targetModel, saved.Protocol)
				modelCfg.Enabled = true
			}
		} else {
			c.Provider = baseRow.Provider
			c.Profile = profile{BaseURL: baseRow.BaseURL, Model: baseRow.Model, Protocol: baseRow.Protocol, APIKey: baseRow.APIKey}
			if reqModel != "" {
				c.Profile.Model = reqModel
			}
			modelCfg = workerconfig.InferModelCapabilities(c.Provider, c.Profile.Model, c.Profile.Protocol)
			modelCfg.Enabled = true
		}
	} else {
		c.Provider = baseRow.Provider
		c.Profile = profile{BaseURL: baseRow.BaseURL, Model: baseRow.Model, Protocol: baseRow.Protocol, APIKey: baseRow.APIKey}
		if reqModel != "" {
			c.Profile.Model = reqModel
		}
		modelCfg = workerconfig.InferModelCapabilities(c.Provider, c.Profile.Model, c.Profile.Protocol)
		modelCfg.Enabled = true
	}

	if rej := applyResolvedModelConfig(&c, modelCfg, reasoningEffort); rej != nil {
		return c, rej, nil
	}
	if params != nil {
		c.Temperature = params.Temperature
		c.MaxTokensOverride = params.MaxTokens
	}
	applyModelBudgets(&c)
	if rej := c.available(); rej != nil {
		return c, rej, nil
	}
	return c, nil, nil
}
