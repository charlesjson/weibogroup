package viewer

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
)

var (
	llmProvidersOrder      = []string{"openai", "deepseek", "volcengine", "opencodego", "custom"}
	llmProviderSlugPattern = regexp.MustCompile(`^[a-z0-9][a-z0-9_-]{0,63}$`)
)

type llmProfileRecord struct {
	BaseURL  string `json:"baseUrl"`
	Model    string `json:"model"`
	Protocol string `json:"protocol"`
	APIKey   string `json:"apiKey,omitempty"`
}

type llmSettingsState struct {
	Enabled         bool
	Provider        string
	Profiles        map[string]llmProfileRecord
	ActiveProfileID *string
	UpdatedAt       int64
}

type llmSavedProfile struct {
	ID         string
	Name       string
	Provider   string
	TemplateID *string
	Enabled    bool
	Protocol   string
	BaseURL    string
	Model      string
	Models     []workerconfig.LLMModelConfig
	APIKey     string
	CreatedAt  int64
	UpdatedAt  int64
}

type resolvedLLMConfig struct {
	Enabled         bool
	Provider        string
	TemplateID      *string
	ActiveProfileID *string
	Protocol        string
	BaseURL         string
	Model           string
	APIKey          string
	Configured      bool
}

var llmTestHTTPClient = &http.Client{
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

func (s *Server) registerLLMSettings() {
	if !s.groups["ai"] {
		return
	}
	s.route("ai", "GET", "/api/admin/llm-settings", s.getLLMSettings)
	s.route("ai", "PATCH", "/api/admin/llm-settings", s.patchLLMSettings)
	s.route("ai", "POST", "/api/admin/llm-settings/profiles", s.createLLMSavedProfile)
	s.route("ai", "POST", "/api/admin/llm-settings/profiles/{id}/activate", s.activateLLMSavedProfile)
	s.route("ai", "DELETE", "/api/admin/llm-settings/profiles/{id}", s.deleteLLMSavedProfile)
	s.route("ai", "POST", "/api/admin/llm-settings/models", s.listLLMModels)
	s.route("ai", "POST", "/api/admin/llm-settings/test", s.testLLMConnection)
}

func normalizeLLMProvider(raw string) string {
	p := strings.ToLower(jsvalue.Trim(raw))
	if p == "opencode-go" {
		return "opencodego"
	}
	return p
}

func isValidLLMProvider(provider string) bool {
	return llmProviderSlugPattern.MatchString(provider)
}

func templateRequiresAPIKey(provider string, templateID *string) bool {
	if templateID != nil && jsvalue.Trim(*templateID) != "" {
		if tpl, ok := workerconfig.FindLLMProviderTemplate(*templateID); ok {
			return tpl.APIKeyRequired
		}
	}
	if tpl, ok := workerconfig.FindLLMProviderTemplate(provider); ok {
		return tpl.APIKeyRequired
	}
	return true
}

func llmProviderDefaults(provider string) (baseURL, model, protocol string) {
	if preset, ok := workerconfig.LLMProviderPresets[provider]; ok {
		return preset.BaseURL, preset.Model, preset.Protocol
	}
	if tpl, ok := workerconfig.FindLLMProviderTemplate(provider); ok {
		m := ""
		for _, dm := range tpl.DefaultModels {
			if dm.Enabled && dm.ID != "" {
				m = dm.ID
				break
			}
		}
		if m == "" && len(tpl.DefaultModels) > 0 {
			m = tpl.DefaultModels[0].ID
		}
		return tpl.BaseURL, m, tpl.Protocol
	}
	return "", "", ""
}

func normalizeModelConfig(m workerconfig.LLMModelConfig, provider, defaultProtocol string) workerconfig.LLMModelConfig {
	m.ID = jsvalue.Trim(m.ID)
	m.Name = jsvalue.Trim(m.Name)
	inferred := workerconfig.InferModelCapabilities(provider, m.ID, defaultProtocol)
	if !isValidLLMProtocol(m.Protocol) {
		if isValidLLMProtocol(inferred.Protocol) {
			m.Protocol = inferred.Protocol
		} else {
			m.Protocol = defaultProtocol
		}
	}
	if !m.SupportsReasoning {
		m.ReasoningWireMode = "none"
		m.ReasoningEfforts = nil
		m.DefaultReasoningEffort = ""
	} else {
		if !workerconfig.IsValidReasoningWireMode(m.ReasoningWireMode) || m.ReasoningWireMode == "none" {
			if inferred.SupportsReasoning && workerconfig.IsValidReasoningWireMode(inferred.ReasoningWireMode) && inferred.ReasoningWireMode != "none" {
				m.ReasoningWireMode = inferred.ReasoningWireMode
			} else if m.Protocol == "anthropic-messages" {
				m.ReasoningWireMode = "anthropic_thinking"
			} else {
				m.ReasoningWireMode = "openai_effort"
			}
		}
		if len(m.ReasoningEfforts) > 0 {
			valid := make([]string, 0, len(m.ReasoningEfforts))
			seen := map[string]bool{}
			for _, e := range m.ReasoningEfforts {
				e = jsvalue.Trim(e)
				if workerconfig.IsValidReasoningEffort(e) && !seen[e] {
					seen[e] = true
					valid = append(valid, e)
				}
			}
			m.ReasoningEfforts = valid
		}
		if m.DefaultReasoningEffort != "" && !workerconfig.IsValidReasoningEffort(m.DefaultReasoningEffort) {
			m.DefaultReasoningEffort = ""
		}
	}
	if m.ContextWindow < 0 {
		m.ContextWindow = 0
	}
	return m
}

func parseSavedProfileModels(raw []byte, provider, primaryModel, protocol string) []workerconfig.LLMModelConfig {
	var parsed []workerconfig.LLMModelConfig
	if len(raw) > 0 {
		_ = json.Unmarshal(raw, &parsed)
	}
	out := make([]workerconfig.LLMModelConfig, 0, len(parsed))
	seen := map[string]bool{}
	for _, m := range parsed {
		id := jsvalue.Trim(m.ID)
		if id == "" || seen[id] {
			continue
		}
		seen[id] = true
		m.ID = id
		out = append(out, normalizeModelConfig(m, provider, protocol))
	}
	if len(out) == 0 {
		pm := jsvalue.Trim(primaryModel)
		if pm != "" {
			fallback := workerconfig.InferModelCapabilities(provider, pm, protocol)
			fallback.Enabled = true
			if !isValidLLMProtocol(fallback.Protocol) {
				fallback.Protocol = protocol
			}
			out = append(out, fallback)
		}
	}
	return out
}

func parseModelsInput(raw any, provider, defaultProtocol string) ([]workerconfig.LLMModelConfig, error) {
	if _, ok := raw.([]any); !ok {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "models must be an array"}
	}
	encoded, err := json.Marshal(raw)
	if err != nil {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "models must be a valid array"}
	}
	type rawModelInput struct {
		ID                     string   `json:"id"`
		Name                   *string  `json:"name"`
		Enabled                *bool    `json:"enabled"`
		Protocol               *string  `json:"protocol"`
		SupportsReasoning      *bool    `json:"supportsReasoning"`
		ReasoningWireMode      *string  `json:"reasoningWireMode"`
		ReasoningEfforts       []string `json:"reasoningEfforts"`
		DefaultReasoningEffort *string  `json:"defaultReasoningEffort"`
		SupportsVision         *bool    `json:"supportsVision"`
		ContextWindow          *int     `json:"contextWindow"`
	}
	var items []rawModelInput
	if err := json.Unmarshal(encoded, &items); err != nil {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "models contains invalid model configuration"}
	}
	out := make([]workerconfig.LLMModelConfig, 0, len(items))
	seen := map[string]bool{}
	for _, item := range items {
		id := jsvalue.Trim(item.ID)
		if id == "" || utf8.RuneCountInString(id) > 200 {
			return nil, apiError{400, "INVALID_LLM_SETTINGS", "each model must have a non-blank id up to 200 characters"}
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		proto := defaultProtocol
		if item.Protocol != nil && jsvalue.Trim(*item.Protocol) != "" {
			p := jsvalue.Trim(*item.Protocol)
			if !isValidLLMProtocol(p) {
				return nil, apiError{400, "INVALID_LLM_SETTINGS", fmt.Sprintf("invalid protocol for model %s", id)}
			}
			proto = p
		}
		m := workerconfig.InferModelCapabilities(provider, id, proto)
		m.ID = id
		m.Protocol = proto
		m.Enabled = true
		if item.Name != nil {
			m.Name = jsvalue.Trim(*item.Name)
		}
		if item.Enabled != nil {
			m.Enabled = *item.Enabled
		}
		if item.SupportsReasoning != nil {
			m.SupportsReasoning = *item.SupportsReasoning
		}
		if item.ReasoningWireMode != nil && jsvalue.Trim(*item.ReasoningWireMode) != "" {
			wm := jsvalue.Trim(*item.ReasoningWireMode)
			if !workerconfig.IsValidReasoningWireMode(wm) {
				return nil, apiError{400, "INVALID_LLM_SETTINGS", fmt.Sprintf("invalid reasoningWireMode for model %s", id)}
			}
			m.ReasoningWireMode = wm
		}
		if item.ReasoningEfforts != nil {
			efforts := make([]string, 0, len(item.ReasoningEfforts))
			seenEffort := map[string]bool{}
			for _, e := range item.ReasoningEfforts {
				e = jsvalue.Trim(e)
				if !workerconfig.IsValidReasoningEffort(e) {
					return nil, apiError{400, "INVALID_LLM_SETTINGS", fmt.Sprintf("invalid reasoningEffort %q for model %s", e, id)}
				}
				if !seenEffort[e] {
					seenEffort[e] = true
					efforts = append(efforts, e)
				}
			}
			m.ReasoningEfforts = efforts
		}
		if item.DefaultReasoningEffort != nil {
			def := jsvalue.Trim(*item.DefaultReasoningEffort)
			if def != "" && !workerconfig.IsValidReasoningEffort(def) {
				return nil, apiError{400, "INVALID_LLM_SETTINGS", fmt.Sprintf("invalid defaultReasoningEffort %q for model %s", def, id)}
			}
			m.DefaultReasoningEffort = def
		}
		if item.SupportsVision != nil {
			m.SupportsVision = *item.SupportsVision
		}
		if item.ContextWindow != nil {
			if *item.ContextWindow < 0 {
				return nil, apiError{400, "INVALID_LLM_SETTINGS", fmt.Sprintf("invalid contextWindow for model %s", id)}
			}
			m.ContextWindow = *item.ContextWindow
		}
		out = append(out, normalizeModelConfig(m, provider, proto))
	}
	return out, nil
}

func ensurePrimaryModelInList(modelsList []workerconfig.LLMModelConfig, provider, primaryModel, protocol string) (string, []workerconfig.LLMModelConfig) {
	model := jsvalue.Trim(primaryModel)
	if model == "" {
		for _, m := range modelsList {
			if m.Enabled && m.ID != "" {
				model = m.ID
				break
			}
		}
		if model == "" && len(modelsList) > 0 {
			model = modelsList[0].ID
		}
	}
	if model != "" {
		found := false
		for _, m := range modelsList {
			if m.ID == model {
				found = true
				break
			}
		}
		if !found {
			added := workerconfig.InferModelCapabilities(provider, model, protocol)
			added.Enabled = true
			if !isValidLLMProtocol(added.Protocol) {
				added.Protocol = protocol
			}
			modelsList = append(modelsList, added)
		}
	}
	return model, modelsList
}

func isValidLLMProtocol(protocol string) bool {
	switch protocol {
	case "chat-completions", "responses", "anthropic-messages":
		return true
	default:
		return false
	}
}

func validateLLMHTTPURL(raw string) (string, bool) {
	trimmed := jsvalue.Trim(raw)
	if trimmed == "" || strings.ContainsAny(trimmed, "?#") {
		return "", false
	}
	u, err := url.Parse(trimmed)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.ForceQuery || u.RawQuery != "" || u.Fragment != "" {
		return "", false
	}
	return strings.TrimRight(u.String(), "/"), true
}

func maskAPIKey(raw string) any {
	v := jsvalue.Trim(raw)
	if v == "" {
		return nil
	}
	runes := []rune(v)
	if len(runes) <= 8 {
		if len(runes) <= 2 {
			return v + "…" + v
		}
		return string(runes[:2]) + "…" + string(runes[len(runes)-2:])
	}
	return string(runes[:4]) + "…" + string(runes[len(runes)-4:])
}

func initialLLMProfiles(cfg workerconfig.LLMConfig) map[string]llmProfileRecord {
	profiles := map[string]llmProfileRecord{}
	for _, provider := range llmProvidersOrder {
		preset := workerconfig.LLMProviderPresets[provider]
		profiles[provider] = llmProfileRecord{
			BaseURL:  preset.BaseURL,
			Model:    preset.Model,
			Protocol: preset.Protocol,
		}
	}
	if cfg.Provider != "" {
		profiles[cfg.Provider] = llmProfileRecord{
			BaseURL:  cfg.BaseURL,
			Model:    cfg.Model,
			Protocol: cfg.Protocol,
			APIKey:   cfg.APIKey,
		}
	}
	return profiles
}

func normalizeLLMProfiles(raw string) (map[string]llmProfileRecord, error) {
	var parsed map[string]llmProfileRecord
	if strings.TrimSpace(raw) == "" {
		parsed = map[string]llmProfileRecord{}
	} else if err := json.Unmarshal([]byte(raw), &parsed); err != nil {
		return nil, err
	}
	out := make(map[string]llmProfileRecord, len(llmProvidersOrder))
	for _, provider := range llmProvidersOrder {
		p, ok := parsed[provider]
		if !ok {
			if len(parsed) == 0 {
				preset := workerconfig.LLMProviderPresets[provider]
				out[provider] = llmProfileRecord{BaseURL: preset.BaseURL, Model: preset.Model, Protocol: preset.Protocol}
				continue
			}
			return nil, fmt.Errorf("llm profile %s is missing from persisted settings", provider)
		}
		p.BaseURL = jsvalue.Trim(p.BaseURL)
		p.Model = jsvalue.Trim(p.Model)
		p.APIKey = jsvalue.Trim(p.APIKey)
		if p.BaseURL == "" || p.Model == "" {
			return nil, fmt.Errorf("llm profile %s baseUrl/model must not be blank", provider)
		}
		if !isValidLLMProtocol(p.Protocol) {
			return nil, fmt.Errorf("invalid llm profile %s protocol", provider)
		}
		out[provider] = p
	}
	for k, p := range parsed {
		if _, exists := out[k]; exists || !isValidLLMProvider(k) {
			continue
		}
		p.BaseURL = jsvalue.Trim(p.BaseURL)
		p.Model = jsvalue.Trim(p.Model)
		p.APIKey = jsvalue.Trim(p.APIKey)
		if p.BaseURL != "" && p.Model != "" && isValidLLMProtocol(p.Protocol) {
			out[k] = p
		}
	}
	return out, nil
}

func (s *Server) ensureLLMSettings(ctx context.Context) (llmSettingsState, error) {
	readRow := func() (llmSettingsState, bool, error) {
		var row models.LLMSettings
		err := s.gdb(ctx).Where("id = ?", 1).Take(&row).Error
		if isNotFound(err) {
			return llmSettingsState{}, false, nil
		}
		if err != nil {
			return llmSettingsState{}, false, err
		}
		profiles, err := normalizeLLMProfiles(row.ProfilesJSON)
		if err != nil {
			return llmSettingsState{}, false, err
		}
		return llmSettingsState{
			Enabled:         row.Enabled == 1,
			Provider:        row.Provider,
			Profiles:        profiles,
			ActiveProfileID: row.ActiveProfileID,
			UpdatedAt:       row.UpdatedAt,
		}, true, nil
	}

	st, found, err := readRow()
	if err != nil || found {
		return st, err
	}
	profiles := initialLLMProfiles(s.cfg.LLM)
	profilesJSON, err := json.Marshal(profiles)
	if err != nil {
		return llmSettingsState{}, err
	}
	enabledInt := 0
	if s.cfg.LLM.Enabled {
		enabledInt = 1
	}
	now := time.Now().Unix()
	initRow := models.LLMSettings{
		ID:           1,
		Enabled:      enabledInt,
		Provider:     s.cfg.LLM.Provider,
		ProfilesJSON: string(profilesJSON),
		UpdatedAt:    now,
	}
	if err := s.gdb(ctx).Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "id"}}, DoNothing: true}).
		Select("ID", "Enabled", "Provider", "ProfilesJSON", "UpdatedAt").
		Create(&initRow).Error; err != nil {
		return llmSettingsState{}, err
	}
	st, found, err = readRow()
	if err != nil {
		return llmSettingsState{}, err
	}
	if !found {
		return llmSettingsState{}, errors.New("LLM settings row could not be initialized")
	}
	return st, nil
}

func savedProfileFromModel(r models.LLMSavedProfile) llmSavedProfile {
	return llmSavedProfile{
		ID:         r.ID,
		Name:       r.Name,
		Provider:   r.Provider,
		TemplateID: r.TemplateID,
		Enabled:    r.Enabled != 0,
		Protocol:   r.Protocol,
		BaseURL:    r.BaseURL,
		Model:      r.Model,
		Models:     parseSavedProfileModels(r.ModelsJSON, r.Provider, r.Model, r.Protocol),
		APIKey:     r.APIKey,
		CreatedAt:  r.CreatedAt,
		UpdatedAt:  r.UpdatedAt,
	}
}

func (s *Server) listLLMSavedProfilesDB(ctx context.Context) ([]llmSavedProfile, error) {
	var rows []models.LLMSavedProfile
	if err := s.gdb(ctx).Order("updated_at DESC, id DESC").Find(&rows).Error; err != nil {
		return nil, err
	}
	out := make([]llmSavedProfile, 0, len(rows))
	for _, r := range rows {
		out = append(out, savedProfileFromModel(r))
	}
	return out, nil
}

func (s *Server) getLLMSavedProfileDB(ctx context.Context, id string) (llmSavedProfile, bool, error) {
	var r models.LLMSavedProfile
	err := s.gdb(ctx).Where("id = ?", id).Take(&r).Error
	if isNotFound(err) {
		return llmSavedProfile{}, false, nil
	}
	if err != nil {
		return llmSavedProfile{}, false, err
	}
	return savedProfileFromModel(r), true, nil
}

func (s *Server) resolveEffectiveLLM(ctx context.Context) (resolvedLLMConfig, error) {
	st, err := s.ensureLLMSettings(ctx)
	if err != nil {
		return resolvedLLMConfig{}, err
	}
	provider := st.Provider
	profile, hasProfile := st.Profiles[provider]
	var templateID *string
	var activeProfileID *string
	if st.ActiveProfileID != nil && *st.ActiveProfileID != "" {
		if saved, ok, err := s.getLLMSavedProfileDB(ctx, *st.ActiveProfileID); err == nil && ok {
			provider = saved.Provider
			templateID = saved.TemplateID
			idCopy := saved.ID
			activeProfileID = &idCopy
			activeProto := saved.Protocol
			for _, m := range saved.Models {
				if m.ID == saved.Model && isValidLLMProtocol(m.Protocol) {
					activeProto = m.Protocol
					break
				}
			}
			profile = llmProfileRecord{
				BaseURL:  saved.BaseURL,
				Model:    saved.Model,
				Protocol: activeProto,
				APIKey:   saved.APIKey,
			}
			hasProfile = true
		}
	}
	if !hasProfile || profile.BaseURL == "" {
		defBase, defModel, defProto := llmProviderDefaults(provider)
		if profile.BaseURL == "" {
			profile.BaseURL = defBase
		}
		if profile.Model == "" {
			profile.Model = defModel
		}
		if profile.Protocol == "" {
			profile.Protocol = defProto
		}
	}
	return resolvedLLMConfig{
		Enabled:         st.Enabled,
		Provider:        provider,
		TemplateID:      templateID,
		ActiveProfileID: activeProfileID,
		Protocol:        profile.Protocol,
		BaseURL:         profile.BaseURL,
		Model:           profile.Model,
		APIKey:          profile.APIKey,
		Configured:      jsvalue.Trim(profile.APIKey) != "" || !templateRequiresAPIKey(provider, templateID),
	}, nil
}

func publicLLMSettingsPayload(st llmSettingsState, saved []llmSavedProfile) object {
	profilesObj := object{}
	for _, provider := range llmProvidersOrder {
		p := st.Profiles[provider]
		profilesObj[provider] = object{
			"baseUrl":          p.BaseURL,
			"model":            p.Model,
			"protocol":         p.Protocol,
			"apiKeyConfigured": jsvalue.Trim(p.APIKey) != "",
			"apiKeyHint":       maskAPIKey(p.APIKey),
		}
	}
	activeID := ""
	if st.ActiveProfileID != nil {
		activeID = *st.ActiveProfileID
	}
	activeProvider := st.Provider
	activeProfile, hasActiveProfile := st.Profiles[st.Provider]
	savedList := make([]object, 0, len(saved))
	for _, p := range saved {
		isActive := activeID != "" && p.ID == activeID
		pModels := p.Models
		if len(pModels) == 0 && jsvalue.Trim(p.Model) != "" {
			pModels = parseSavedProfileModels(nil, p.Provider, p.Model, p.Protocol)
		}
		if pModels == nil {
			pModels = []workerconfig.LLMModelConfig{}
		}
		if isActive {
			activeProvider = p.Provider
			activeProto := p.Protocol
			for _, m := range pModels {
				if m.ID == p.Model && isValidLLMProtocol(m.Protocol) {
					activeProto = m.Protocol
					break
				}
			}
			activeProfile = llmProfileRecord{
				BaseURL:  p.BaseURL,
				Model:    p.Model,
				Protocol: activeProto,
				APIKey:   p.APIKey,
			}
			hasActiveProfile = true
		}
		var templateIDVal any
		if p.TemplateID != nil && jsvalue.Trim(*p.TemplateID) != "" {
			templateIDVal = *p.TemplateID
		}
		savedList = append(savedList, object{
			"id":               p.ID,
			"name":             p.Name,
			"provider":         p.Provider,
			"templateId":       templateIDVal,
			"enabled":          p.Enabled,
			"protocol":         p.Protocol,
			"baseUrl":          p.BaseURL,
			"model":            p.Model,
			"models":           pModels,
			"apiKeyConfigured": jsvalue.Trim(p.APIKey) != "",
			"apiKeyHint":       maskAPIKey(p.APIKey),
			"isActive":         isActive,
		})
	}
	if !hasActiveProfile || activeProfile.BaseURL == "" {
		defBase, defModel, defProto := llmProviderDefaults(activeProvider)
		if activeProfile.BaseURL == "" {
			activeProfile.BaseURL = defBase
		}
		if activeProfile.Model == "" {
			activeProfile.Model = defModel
		}
		if activeProfile.Protocol == "" {
			activeProfile.Protocol = defProto
		}
	}
	return object{
		"enabled":           st.Enabled,
		"provider":          activeProvider,
		"protocol":          activeProfile.Protocol,
		"baseUrl":           activeProfile.BaseURL,
		"model":             activeProfile.Model,
		"profiles":          profilesObj,
		"savedProfiles":     savedList,
		"providerTemplates": workerconfig.LLMProviderTemplates(),
		"updatedAt":         st.UpdatedAt,
	}
}

func (s *Server) recordSecurityAuditEvent(ctx context.Context, r *request, actorID, action string, detail object) {
	rawDetail, _ := json.Marshal(detail)
	if len(rawDetail) == 0 {
		rawDetail = []byte("{}")
	}
	ip, _ := s.ingress.client(r.Request)
	ua := r.Header.Get("User-Agent")
	ev := models.SecurityAuditEvent{
		ActorUserID: optStrPtr(actorID),
		Action:      action,
		Outcome:     "success",
		IPAddress:   optStrPtr(ip),
		UserAgent:   optStrPtr(ua),
		DetailJSON:  rawDetail,
		CreatedAt:   time.Now().Unix(),
	}
	_ = s.gdb(ctx).Select("ActorUserID", "Action", "Outcome", "IPAddress", "UserAgent", "DetailJSON", "CreatedAt").Create(&ev).Error
}

func (s *Server) llmSettingsResponse(ctx context.Context) (object, error) {
	st, err := s.ensureLLMSettings(ctx)
	if err != nil {
		return nil, err
	}
	saved, err := s.listLLMSavedProfilesDB(ctx)
	if err != nil {
		return nil, err
	}
	return publicLLMSettingsPayload(st, saved), nil
}

func (s *Server) getLLMSettings(r *request) (any, error) {
	if err := s.requireAdmin(r.Context(), r.owner); err != nil {
		return nil, err
	}
	return s.llmSettingsResponse(r.Context())
}

func applyLLMSettingsPatch(current llmSettingsState, body object, now int64) (llmSettingsState, bool, error) {
	nextEnabled := current.Enabled
	if v, ok := body["enabled"].(bool); ok {
		nextEnabled = v
	}
	_, hasProvider := body["provider"]
	_, hasProtocol := body["protocol"]
	_, hasBaseURL := body["baseUrl"]
	_, hasModel := body["model"]
	_, hasAPIKey := body["apiKey"]
	changesProfile := hasProvider || hasProtocol || hasBaseURL || hasModel || hasAPIKey

	if !changesProfile {
		var nextActiveID *string
		if current.ActiveProfileID != nil {
			v := *current.ActiveProfileID
			nextActiveID = &v
		}
		return llmSettingsState{
			Enabled:         nextEnabled,
			Provider:        current.Provider,
			Profiles:        current.Profiles,
			ActiveProfileID: nextActiveID,
			UpdatedAt:       now,
		}, false, nil
	}

	profiles := make(map[string]llmProfileRecord, len(current.Profiles)+1)
	for k, v := range current.Profiles {
		profiles[k] = v
	}

	provider := current.Provider
	if p := normalizeLLMProvider(txt(body["provider"])); p != "" {
		provider = p
	}
	if !isValidLLMProvider(provider) {
		return llmSettingsState{}, true, apiError{400, "INVALID_LLM_SETTINGS", "provider must be a valid provider slug"}
	}
	curProfile := profiles[provider]
	defBase, defModel, defProto := llmProviderDefaults(provider)
	baseURLRaw := jsvalue.Trim(txt(body["baseUrl"]))
	if baseURLRaw == "" {
		baseURLRaw = curProfile.BaseURL
	}
	if baseURLRaw == "" {
		baseURLRaw = defBase
	}
	normalizedBaseURL, okURL := validateLLMHTTPURL(baseURLRaw)
	if !okURL {
		return llmSettingsState{}, true, apiError{400, "INVALID_LLM_SETTINGS", "baseUrl must be a valid HTTP(S) URL"}
	}
	model := jsvalue.Trim(txt(body["model"]))
	if model == "" {
		model = curProfile.Model
	}
	if model == "" {
		model = defModel
	}
	if model == "" {
		return llmSettingsState{}, true, apiError{400, "INVALID_LLM_SETTINGS", "model must not be blank"}
	}
	protocol := txt(body["protocol"])
	if protocol == "" {
		protocol = curProfile.Protocol
	}
	if protocol == "" {
		protocol = defProto
	}
	if !isValidLLMProtocol(protocol) {
		return llmSettingsState{}, true, apiError{400, "INVALID_LLM_SETTINGS", "protocol must be chat-completions, responses, or anthropic-messages"}
	}

	nextAPIKey := curProfile.APIKey
	if rawKey, hasKey := body["apiKey"]; hasKey {
		if rawKey == nil {
			nextAPIKey = ""
		} else if trimmed := jsvalue.Trim(txt(rawKey)); trimmed != "" {
			nextAPIKey = trimmed
		}
	}
	profiles[provider] = llmProfileRecord{
		BaseURL:  normalizedBaseURL,
		Model:    model,
		Protocol: protocol,
		APIKey:   nextAPIKey,
	}

	return llmSettingsState{
		Enabled:         nextEnabled,
		Provider:        provider,
		Profiles:        profiles,
		ActiveProfileID: nil,
		UpdatedAt:       now,
	}, true, nil
}

func (s *Server) patchLLMSettings(r *request) (any, error) {
	if err := s.requireAdmin(r.Context(), r.owner); err != nil {
		return nil, err
	}
	if _, err := s.ensureLLMSettings(r.Context()); err != nil {
		return nil, err
	}
	var updated llmSettingsState
	err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var row models.LLMSettings
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ?", 1).Take(&row).Error; err != nil {
			return err
		}
		profiles, err := normalizeLLMProfiles(row.ProfilesJSON)
		if err != nil {
			return err
		}
		current := llmSettingsState{
			Enabled:         row.Enabled == 1,
			Provider:        row.Provider,
			Profiles:        profiles,
			ActiveProfileID: row.ActiveProfileID,
			UpdatedAt:       row.UpdatedAt,
		}
		now := time.Now().Unix()
		nextState, changesProfile, err := applyLLMSettingsPatch(current, r.body, now)
		if err != nil {
			return err
		}
		nextEnabledInt := 0
		if nextState.Enabled {
			nextEnabledInt = 1
		}
		if !changesProfile {
			if err := tx.Model(&models.LLMSettings{}).Where("id = ?", 1).Updates(map[string]any{
				"enabled":    nextEnabledInt,
				"updated_at": now,
			}).Error; err != nil {
				return err
			}
			updated = nextState
			return nil
		}
		encodedProfiles, err := json.Marshal(nextState.Profiles)
		if err != nil {
			return err
		}
		if err := tx.Model(&models.LLMSettings{}).Where("id = ?", 1).Updates(map[string]any{
			"enabled":           nextEnabledInt,
			"provider":          nextState.Provider,
			"profiles_json":     string(encodedProfiles),
			"active_profile_id": nextState.ActiveProfileID,
			"updated_at":        now,
		}).Error; err != nil {
			return err
		}
		updated = nextState
		return nil
	})
	if err != nil {
		return nil, err
	}
	s.recordSecurityAuditEvent(r.Context(), r, r.owner, "llm.settings.update", object{
		"provider": updated.Provider,
		"enabled":  updated.Enabled,
	})
	saved, err := s.listLLMSavedProfilesDB(r.Context())
	if err != nil {
		return nil, err
	}
	return publicLLMSettingsPayload(updated, saved), nil
}

func (s *Server) resolveLLMCredentialInput(ctx context.Context, body object) (provider, protocol, baseURL, apiKey string, err error) {
	provider = normalizeLLMProvider(txt(body["provider"]))
	templateID := optStrPtr(normalizeLLMProvider(txt(body["templateId"])))
	protocol = jsvalue.Trim(txt(body["protocol"]))
	var okURL bool
	baseURL, okURL = validateLLMHTTPURL(txt(body["baseUrl"]))
	apiKey = jsvalue.Trim(txt(body["apiKey"]))
	profileID := jsvalue.Trim(txt(body["profileId"]))

	if profileID != "" {
		if saved, ok, gerr := s.getLLMSavedProfileDB(ctx, profileID); gerr == nil && ok {
			if provider == "" {
				provider = saved.Provider
			}
			if templateID == nil {
				templateID = saved.TemplateID
			}
			if protocol == "" {
				protocol = saved.Protocol
			}
			if !okURL {
				baseURL, okURL = validateLLMHTTPURL(saved.BaseURL)
			}
			if apiKey == "" && okURL && (provider == "" || saved.Provider == provider) && strings.TrimRight(saved.BaseURL, "/") == baseURL {
				if k := jsvalue.Trim(saved.APIKey); k != "" {
					apiKey = k
				}
			}
		}
	}

	if apiKey == "" && okURL {
		st, serr := s.ensureLLMSettings(ctx)
		if serr == nil {
			var candidates []llmProfileRecord
			if st.ActiveProfileID != nil && *st.ActiveProfileID != "" {
				if saved, ok, gerr := s.getLLMSavedProfileDB(ctx, *st.ActiveProfileID); gerr == nil && ok {
					if provider == "" || saved.Provider == provider {
						candidates = append(candidates, llmProfileRecord{
							BaseURL: saved.BaseURL, Model: saved.Model, Protocol: saved.Protocol, APIKey: saved.APIKey,
						})
					}
				}
			}
			if provider != "" {
				if rec, ok := st.Profiles[provider]; ok {
					candidates = append(candidates, rec)
				}
			} else {
				for _, k := range llmProvidersOrder {
					candidates = append(candidates, st.Profiles[k])
				}
			}
			for _, c := range candidates {
				if nURL, ok := validateLLMHTTPURL(c.BaseURL); ok && nURL == baseURL && jsvalue.Trim(c.APIKey) != "" {
					apiKey = jsvalue.Trim(c.APIKey)
					break
				}
			}
		}
	}
	if !okURL {
		return "", "", "", "", apiError{400, "INVALID_LLM_SETTINGS", "baseUrl must be a valid HTTP(S) URL"}
	}
	if apiKey == "" && templateRequiresAPIKey(provider, templateID) {
		return "", "", "", "", apiError{400, "INVALID_LLM_SETTINGS", "apiKey must not be blank; enter it once or select a saved profile"}
	}
	return provider, protocol, baseURL, apiKey, nil
}

func (s *Server) createLLMSavedProfile(r *request) (any, error) {
	if err := s.requireAdmin(r.Context(), r.owner); err != nil {
		return nil, err
	}
	profileID := jsvalue.Trim(txt(r.body["profileId"]))
	var existing llmSavedProfile
	hasExisting := false
	if profileID != "" {
		saved, ok, err := s.getLLMSavedProfileDB(r.Context(), profileID)
		if err != nil {
			return nil, err
		}
		if !ok {
			return nil, apiError{404, "LLM_PROFILE_NOT_FOUND", "The saved profile was not found"}
		}
		existing = saved
		hasExisting = true
	}

	provider := normalizeLLMProvider(txt(r.body["provider"]))
	if !isValidLLMProvider(provider) {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "provider must be a valid provider slug"}
	}
	protocol := jsvalue.Trim(txt(r.body["protocol"]))
	if !isValidLLMProtocol(protocol) {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "protocol must be chat-completions, responses, or anthropic-messages"}
	}
	baseURL, okURL := validateLLMHTTPURL(txt(r.body["baseUrl"]))
	if !okURL {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "baseUrl must be a valid HTTP(S) URL"}
	}
	name := jsvalue.Trim(txt(r.body["name"]))
	if name == "" {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "name must not be blank"}
	}

	var templateID *string
	if rawTID, hasTID := r.body["templateId"]; hasTID {
		if rawTID == nil {
			templateID = nil
		} else {
			tid := normalizeLLMProvider(txt(rawTID))
			if tid == "" {
				templateID = nil
			} else if !isValidLLMProvider(tid) {
				return nil, apiError{400, "INVALID_LLM_SETTINGS", "templateId must be a valid template slug"}
			} else {
				templateID = &tid
			}
		}
	} else if hasExisting && existing.Provider == provider {
		templateID = existing.TemplateID
	} else if tpl, ok := workerconfig.FindLLMProviderTemplate(provider); ok {
		tid := tpl.ID
		templateID = &tid
	}

	enabled := true
	if hasExisting {
		enabled = existing.Enabled
	}
	if v, ok := r.body["enabled"].(bool); ok {
		enabled = v
	}

	apiKey := ""
	explicitClearKey := false
	if rawKey, hasKey := r.body["apiKey"]; hasKey {
		if rawKey == nil {
			explicitClearKey = true
		} else {
			apiKey = jsvalue.Trim(txt(rawKey))
		}
	}
	if apiKey == "" && !explicitClearKey {
		if hasExisting {
			apiKey = jsvalue.Trim(existing.APIKey)
		} else if _, _, _, resolvedKey, err := s.resolveLLMCredentialInput(r.Context(), r.body); err == nil {
			apiKey = resolvedKey
		}
	}
	if apiKey == "" && templateRequiresAPIKey(provider, templateID) {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "apiKey must not be blank; enter it once or select a saved profile"}
	}

	var modelsList []workerconfig.LLMModelConfig
	if rawModels, hasModels := r.body["models"]; hasModels && rawModels != nil {
		var err error
		modelsList, err = parseModelsInput(rawModels, provider, protocol)
		if err != nil {
			return nil, err
		}
	} else if hasExisting && existing.Provider == provider {
		modelsList = append([]workerconfig.LLMModelConfig(nil), existing.Models...)
	}
	model, modelsList := ensurePrimaryModelInList(modelsList, provider, txt(r.body["model"]), protocol)
	if model == "" {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "model must not be blank"}
	}
	encodedModels, err := json.Marshal(modelsList)
	if err != nil {
		return nil, err
	}

	activate, _ := r.body["activate"].(bool)
	enabledInt := 0
	if enabled {
		enabledInt = 1
	}

	if _, err := s.ensureLLMSettings(r.Context()); err != nil {
		return nil, err
	}
	if err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var row models.LLMSettings
		if err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ?", 1).Take(&row).Error; err != nil {
			return err
		}
		now := time.Now().Unix()
		if profileID != "" {
			res := tx.Model(&models.LLMSavedProfile{}).Where("id = ?", profileID).Updates(map[string]any{
				"name":        name,
				"provider":    provider,
				"template_id": templateID,
				"enabled":     enabledInt,
				"protocol":    protocol,
				"base_url":    baseURL,
				"model":       model,
				"models_json": encodedModels,
				"api_key":     apiKey,
				"updated_at":  now,
			})
			if res.Error != nil {
				return res.Error
			}
			if res.RowsAffected == 0 {
				return apiError{404, "LLM_PROFILE_NOT_FOUND", "The saved profile was not found"}
			}
		} else {
			profileID = uuid.NewString()
			rec := models.LLMSavedProfile{
				ID:         profileID,
				Name:       name,
				Provider:   provider,
				TemplateID: templateID,
				Enabled:    enabledInt,
				Protocol:   protocol,
				BaseURL:    baseURL,
				Model:      model,
				ModelsJSON: encodedModels,
				APIKey:     apiKey,
				CreatedAt:  now,
				UpdatedAt:  now,
			}
			if err := tx.Select("ID", "Name", "Provider", "TemplateID", "Enabled", "Protocol", "BaseURL", "Model", "ModelsJSON", "APIKey", "CreatedAt", "UpdatedAt").Create(&rec).Error; err != nil {
				return err
			}
		}
		if activate {
			if err := tx.Model(&models.LLMSettings{}).Where("id = ?", 1).Updates(map[string]any{
				"active_profile_id": profileID,
				"provider":          provider,
				"updated_at":        now,
			}).Error; err != nil {
				return err
			}
		}
		return nil
	}); err != nil {
		return nil, err
	}
	action := "llm.profile.create"
	if hasExisting {
		action = "llm.profile.update"
	}
	s.recordSecurityAuditEvent(r.Context(), r, r.owner, action, object{
		"profileId": profileID,
		"provider":  provider,
		"activated": activate,
	})
	return s.llmSettingsResponse(r.Context())
}

func (s *Server) activateLLMSavedProfile(r *request) (any, error) {
	if err := s.requireAdmin(r.Context(), r.owner); err != nil {
		return nil, err
	}
	id := r.PathValue("id")
	requestedModel := jsvalue.Trim(txt(r.body["model"]))
	if utf8.RuneCountInString(requestedModel) > 200 {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "model must be at most 200 characters"}
	}
	if _, err := s.ensureLLMSettings(r.Context()); err != nil {
		return nil, err
	}
	if err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var dummy int
		if err := tx.Model(&models.LLMSettings{}).Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ?", 1).Select("id").Take(&dummy).Error; err != nil {
			return err
		}
		var saved models.LLMSavedProfile
		err := tx.Model(&models.LLMSavedProfile{}).Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ?", id).Take(&saved).Error
		if isNotFound(err) {
			return apiError{404, "LLM_PROFILE_NOT_FOUND", "The saved profile was not found"}
		}
		if err != nil {
			return err
		}
		now := time.Now().Unix()
		if requestedModel != "" {
			modelsList := parseSavedProfileModels(saved.ModelsJSON, saved.Provider, saved.Model, saved.Protocol)
			found := false
			for i := range modelsList {
				if modelsList[i].ID == requestedModel {
					modelsList[i].Enabled = true
					found = true
					break
				}
			}
			if !found {
				added := workerconfig.InferModelCapabilities(saved.Provider, requestedModel, saved.Protocol)
				added.Enabled = true
				if !isValidLLMProtocol(added.Protocol) {
					added.Protocol = saved.Protocol
				}
				modelsList = append(modelsList, added)
			}
			encodedModels, merr := json.Marshal(modelsList)
			if merr != nil {
				return merr
			}
			if err := tx.Model(&models.LLMSavedProfile{}).Where("id = ?", id).Updates(map[string]any{
				"model":       requestedModel,
				"models_json": encodedModels,
				"enabled":     1,
				"updated_at":  now,
			}).Error; err != nil {
				return err
			}
		} else if saved.Enabled == 0 {
			if err := tx.Model(&models.LLMSavedProfile{}).Where("id = ?", id).Updates(map[string]any{
				"enabled":    1,
				"updated_at": now,
			}).Error; err != nil {
				return err
			}
		}
		return tx.Model(&models.LLMSettings{}).Where("id = ?", 1).Updates(map[string]any{
			"active_profile_id": id,
			"provider":          saved.Provider,
			"updated_at":        now,
		}).Error
	}); err != nil {
		return nil, err
	}
	auditDetail := object{"profileId": id}
	if requestedModel != "" {
		auditDetail["model"] = requestedModel
	}
	s.recordSecurityAuditEvent(r.Context(), r, r.owner, "llm.profile.activate", auditDetail)
	return s.llmSettingsResponse(r.Context())
}

func (s *Server) deleteLLMSavedProfile(r *request) (any, error) {
	if err := s.requireAdmin(r.Context(), r.owner); err != nil {
		return nil, err
	}
	id := r.PathValue("id")
	if _, err := s.ensureLLMSettings(r.Context()); err != nil {
		return nil, err
	}
	if err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var activeID sql.NullString
		if err := tx.Model(&models.LLMSettings{}).Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ?", 1).Select("active_profile_id").Take(&activeID).Error; err != nil {
			return err
		}
		res := tx.Where("id = ?", id).Delete(&models.LLMSavedProfile{})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return apiError{404, "LLM_PROFILE_NOT_FOUND", "The saved profile was not found"}
		}
		if activeID.Valid && activeID.String == id {
			return tx.Model(&models.LLMSettings{}).Where("id = ?", 1).Updates(map[string]any{
				"active_profile_id": nil,
				"updated_at":        time.Now().Unix(),
			}).Error
		}
		return nil
	}); err != nil {
		return nil, err
	}
	s.recordSecurityAuditEvent(r.Context(), r, r.owner, "llm.profile.delete", object{"profileId": id})
	return s.llmSettingsResponse(r.Context())
}

func llmEndpointURL(base, suffix string) (string, error) {
	u, err := url.Parse(base)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", errors.New("invalid provider URL")
	}
	p := strings.TrimRight(u.Path, "/")
	for _, s := range []string{"/chat/completions", "/responses", "/messages", "/models"} {
		if strings.HasSuffix(p, s) {
			p = strings.TrimSuffix(p, s)
			break
		}
	}
	u.Path = "/" + strings.TrimLeft(p+"/"+suffix, "/")
	return u.String(), nil
}

func llmRequestHeaders(protocol, apiKey string) map[string]string {
	headers := map[string]string{"Content-Type": "application/json"}
	if protocol == "anthropic-messages" {
		headers["anthropic-version"] = "2023-06-01"
		if apiKey != "" {
			headers["x-api-key"] = apiKey
		}
		return headers
	}
	if apiKey != "" {
		headers["Authorization"] = "Bearer " + apiKey
	}
	return headers
}

func formatLLMHTTPStatusError(prefix string, status int) string {
	switch status {
	case http.StatusUnauthorized:
		return fmt.Sprintf("%s: authentication failed (HTTP 401), please check your API key", prefix)
	case http.StatusForbidden:
		return fmt.Sprintf("%s: access forbidden (HTTP 403), API key lacks permission for this endpoint or model", prefix)
	case http.StatusNotFound:
		return fmt.Sprintf("%s: endpoint or model not found (HTTP 404), please check baseUrl, protocol, and model", prefix)
	case http.StatusTooManyRequests:
		return fmt.Sprintf("%s: rate limited by provider (HTTP 429)", prefix)
	default:
		return fmt.Sprintf("%s returned HTTP %d", prefix, status)
	}
}

func (s *Server) doLLMHTTP(ctx context.Context, method, target string, headers map[string]string, body any) (int, []byte, error) {
	timeout := time.Duration(s.cfg.LLM.RequestTimeoutMS) * time.Millisecond
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	if timeout > 120*time.Second {
		timeout = 120 * time.Second
	}
	maxBytes := int64(s.cfg.LLM.MaxResponseBytes)
	if maxBytes <= 0 {
		maxBytes = 64 << 20
	}
	reqCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	var bodyReader io.Reader
	if body != nil {
		raw, err := json.Marshal(body)
		if err != nil {
			return 0, nil, err
		}
		bodyReader = bytes.NewReader(raw)
	}
	req, err := http.NewRequestWithContext(reqCtx, method, target, bodyReader)
	if err != nil {
		return 0, nil, apiError{502, "LLM_PROVIDER_REQUEST_FAILED", err.Error()}
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := llmTestHTTPClient.Do(req)
	if err != nil {
		if errors.Is(err, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
			return 0, nil, apiError{504, "LLM_PROVIDER_TIMEOUT", "LLM request timed out"}
		}
		return 0, nil, apiError{502, "LLM_PROVIDER_REQUEST_FAILED", "LLM request failed before a response was received"}
	}
	defer resp.Body.Close()
	data, readErr := io.ReadAll(io.LimitReader(resp.Body, maxBytes+1))
	if readErr != nil {
		if errors.Is(readErr, context.DeadlineExceeded) || errors.Is(reqCtx.Err(), context.DeadlineExceeded) {
			return 0, nil, apiError{504, "LLM_PROVIDER_TIMEOUT", "LLM request timed out"}
		}
		return resp.StatusCode, nil, apiError{502, "LLM_PROVIDER_RESPONSE_READ_FAILED", "LLM response could not be read"}
	}
	if int64(len(data)) > maxBytes {
		return resp.StatusCode, nil, apiError{502, "LLM_PROVIDER_RESPONSE_TOO_LARGE", fmt.Sprintf("LLM response exceeded %d byte limit", maxBytes)}
	}
	return resp.StatusCode, data, nil
}

func remapLLMUpstreamError(err error, targetCode string) error {
	var ae apiError
	if errors.As(err, &ae) && ae.code != "LLM_PROVIDER_TIMEOUT" && ae.code != "LLM_PROVIDER_RESPONSE_TOO_LARGE" {
		ae.code = targetCode
		return ae
	}
	return err
}

func (s *Server) listLLMModels(r *request) (any, error) {
	if err := s.requireAdmin(r.Context(), r.owner); err != nil {
		return nil, err
	}
	provider, protocol, baseURL, apiKey, err := s.resolveLLMCredentialInput(r.Context(), r.body)
	if err != nil {
		return nil, err
	}
	endpoint, err := llmEndpointURL(baseURL, "models")
	if err != nil {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "baseUrl must be a valid HTTP(S) URL"}
	}
	status, raw, err := s.doLLMHTTP(r.Context(), http.MethodGet, endpoint, llmRequestHeaders(protocol, apiKey), nil)
	if err != nil {
		return nil, remapLLMUpstreamError(err, "LLM_MODEL_LIST_FAILED")
	}
	if status < 200 || status >= 300 {
		return nil, apiError{502, "LLM_MODEL_LIST_FAILED", formatLLMHTTPStatusError("LLM model listing", status)}
	}
	var parsed struct {
		Data []struct {
			ID any `json:"id"`
		} `json:"data"`
	}
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed.Data == nil {
		return nil, apiError{502, "LLM_MODEL_LIST_FAILED", "LLM model listing returned no models"}
	}
	seen := map[string]bool{}
	modelsOut := []string{}
	for _, item := range parsed.Data {
		idStr, ok := item.ID.(string)
		if !ok {
			continue
		}
		m := jsvalue.Trim(idStr)
		if m == "" || utf8.RuneCountInString(m) > 200 || seen[m] {
			continue
		}
		seen[m] = true
		modelsOut = append(modelsOut, m)
		if len(modelsOut) >= 100 {
			break
		}
	}
	if len(modelsOut) == 0 {
		return nil, apiError{502, "LLM_MODEL_LIST_FAILED", "LLM model listing returned no usable models"}
	}
	sort.Strings(modelsOut)
	modelDetails := make([]workerconfig.LLMModelConfig, 0, len(modelsOut))
	for _, m := range modelsOut {
		detail := workerconfig.InferModelCapabilities(provider, m, protocol)
		detail.Enabled = true
		if !isValidLLMProtocol(detail.Protocol) && isValidLLMProtocol(protocol) {
			detail.Protocol = protocol
		}
		modelDetails = append(modelDetails, detail)
	}
	return object{
		"models":       modelsOut,
		"modelDetails": modelDetails,
	}, nil
}

func (s *Server) testLLMConnection(r *request) (any, error) {
	if err := s.requireAdmin(r.Context(), r.owner); err != nil {
		return nil, err
	}
	_, protocol, baseURL, apiKey, err := s.resolveLLMCredentialInput(r.Context(), r.body)
	if err != nil {
		return nil, err
	}
	model := jsvalue.Trim(txt(r.body["model"]))
	if model == "" {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "model must not be blank"}
	}
	normModel := strings.TrimPrefix(strings.TrimPrefix(model, "opencode-go/"), "OPENCODE-GO/")
	var suffix string
	var payload object
	switch protocol {
	case "responses":
		suffix = "responses"
		payload = object{
			"model":             normModel,
			"input":             []object{{"role": "user", "content": []object{{"type": "input_text", "text": "Reply with OK."}}}},
			"max_output_tokens": 16,
		}
		if s.cfg.LLM.Effort != "" {
			payload["reasoning"] = object{"effort": s.cfg.LLM.Effort}
		}
	case "anthropic-messages":
		suffix = "messages"
		payload = object{
			"model":       normModel,
			"messages":    []object{{"role": "user", "content": []object{{"type": "text", "text": "Reply with OK."}}}},
			"max_tokens":  16,
			"temperature": 0.2,
		}
	default:
		suffix = "chat/completions"
		payload = object{
			"model":       normModel,
			"messages":    []object{{"role": "user", "content": "Reply with OK."}},
			"temperature": 0.2,
			"max_tokens":  16,
		}
	}
	endpoint, err := llmEndpointURL(baseURL, suffix)
	if err != nil {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "baseUrl must be a valid HTTP(S) URL"}
	}
	startedAt := time.Now()
	status, raw, err := s.doLLMHTTP(r.Context(), http.MethodPost, endpoint, llmRequestHeaders(protocol, apiKey), payload)
	latencyMs := time.Since(startedAt).Milliseconds()
	if err != nil {
		return nil, remapLLMUpstreamError(err, "LLM_CONNECTION_FAILED")
	}
	if status < 200 || status >= 300 {
		return nil, apiError{502, "LLM_CONNECTION_FAILED", formatLLMHTTPStatusError("LLM provider", status)}
	}
	var parsed object
	if err := json.Unmarshal(raw, &parsed); err != nil || parsed == nil {
		return nil, apiError{502, "LLM_CONNECTION_FAILED", "Invalid JSON from provider"}
	}
	switch protocol {
	case "responses":
		outArr, ok := parsed["output"].([]any)
		if !ok {
			return nil, apiError{502, "LLM_CONNECTION_FAILED", "LLM provider returned no Responses output"}
		}
		if txt(parsed["status"]) == "incomplete" && txt(obj(parsed["incomplete_details"])["reason"]) == "max_output_tokens" {
			return object{"ok": true, "model": model, "latencyMs": latencyMs}, nil
		}
		hasContent := jsvalue.Trim(txt(parsed["output_text"])) != ""
		for _, item := range outArr {
			m := obj(item)
			if m == nil {
				continue
			}
			itemType := txt(m["type"])
			if itemType == "message" {
				if parts, ok := m["content"].([]any); ok {
					for _, part := range parts {
						if pm := obj(part); pm != nil && txt(pm["text"]) != "" {
							hasContent = true
						}
					}
				}
			} else if itemType == "reasoning" {
				if parts, ok := m["summary"].([]any); ok && len(parts) > 0 {
					hasContent = true
				}
				if parts, ok := m["content"].([]any); ok && len(parts) > 0 {
					hasContent = true
				}
			}
		}
		if !hasContent {
			return nil, apiError{502, "LLM_CONNECTION_FAILED", "LLM provider returned an empty chat message"}
		}
	case "anthropic-messages":
		arr, ok := parsed["content"].([]any)
		if !ok {
			return nil, apiError{502, "LLM_CONNECTION_FAILED", "LLM provider returned no Anthropic message content"}
		}
		if txt(parsed["stop_reason"]) == "max_tokens" {
			return object{"ok": true, "model": model, "latencyMs": latencyMs}, nil
		}
		hasContent := false
		for _, item := range arr {
			if m := obj(item); m != nil {
				if txt(m["type"]) == "text" && jsvalue.Trim(txt(m["text"])) != "" {
					hasContent = true
				} else if txt(m["type"]) == "thinking" && jsvalue.Trim(txt(m["thinking"])) != "" {
					hasContent = true
				}
			}
		}
		if !hasContent {
			return nil, apiError{502, "LLM_CONNECTION_FAILED", "LLM provider returned an empty chat message"}
		}
	default:
		choices, ok := parsed["choices"].([]any)
		if !ok || len(choices) == 0 {
			return nil, apiError{502, "LLM_CONNECTION_FAILED", "LLM provider returned no chat choices"}
		}
		first := obj(choices[0])
		if first == nil {
			return nil, apiError{502, "LLM_CONNECTION_FAILED", "LLM provider returned an empty chat message"}
		}
		if txt(first["finish_reason"]) == "length" {
			return object{"ok": true, "model": model, "latencyMs": latencyMs}, nil
		}
		msg := obj(first["message"])
		if msg == nil || (jsvalue.Trim(txt(msg["content"])) == "" && jsvalue.Trim(txt(msg["reasoning_content"])) == "" && jsvalue.Trim(txt(msg["reasoning"])) == "") {
			return nil, apiError{502, "LLM_CONNECTION_FAILED", "LLM provider returned an empty chat message"}
		}
	}
	return object{"ok": true, "model": model, "latencyMs": latencyMs}, nil
}
