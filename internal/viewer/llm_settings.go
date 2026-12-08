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
	"slices"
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

var llmProvidersOrder = []string{"openai", "deepseek", "volcengine", "opencodego", "custom"}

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
	ID        string
	Name      string
	Provider  string
	Protocol  string
	BaseURL   string
	Model     string
	APIKey    string
	CreatedAt int64
	UpdatedAt int64
}

type resolvedLLMConfig struct {
	Enabled    bool
	Provider   string
	Protocol   string
	BaseURL    string
	Model      string
	APIKey     string
	Configured bool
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

func isValidLLMProvider(provider string) bool {
	return slices.Contains(llmProvidersOrder, provider)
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
		ID:        r.ID,
		Name:      r.Name,
		Provider:  r.Provider,
		Protocol:  r.Protocol,
		BaseURL:   r.BaseURL,
		Model:     r.Model,
		APIKey:    r.APIKey,
		CreatedAt: r.CreatedAt,
		UpdatedAt: r.UpdatedAt,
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
	profile := st.Profiles[provider]
	if st.ActiveProfileID != nil && *st.ActiveProfileID != "" {
		if saved, ok, err := s.getLLMSavedProfileDB(ctx, *st.ActiveProfileID); err == nil && ok {
			provider = saved.Provider
			profile = llmProfileRecord{
				BaseURL:  saved.BaseURL,
				Model:    saved.Model,
				Protocol: saved.Protocol,
				APIKey:   saved.APIKey,
			}
		}
	}
	return resolvedLLMConfig{
		Enabled:    st.Enabled,
		Provider:   provider,
		Protocol:   profile.Protocol,
		BaseURL:    profile.BaseURL,
		Model:      profile.Model,
		APIKey:     profile.APIKey,
		Configured: jsvalue.Trim(profile.APIKey) != "",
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
	activeProfile := st.Profiles[st.Provider]
	savedList := make([]object, 0, len(saved))
	for _, p := range saved {
		isActive := activeID != "" && p.ID == activeID
		if isActive {
			activeProvider = p.Provider
			activeProfile = llmProfileRecord{
				BaseURL:  p.BaseURL,
				Model:    p.Model,
				Protocol: p.Protocol,
				APIKey:   p.APIKey,
			}
		}
		savedList = append(savedList, object{
			"id":               p.ID,
			"name":             p.Name,
			"provider":         p.Provider,
			"protocol":         p.Protocol,
			"baseUrl":          p.BaseURL,
			"model":            p.Model,
			"apiKeyConfigured": jsvalue.Trim(p.APIKey) != "",
			"apiKeyHint":       maskAPIKey(p.APIKey),
			"isActive":         isActive,
		})
	}
	return object{
		"enabled":       st.Enabled,
		"provider":      activeProvider,
		"protocol":      activeProfile.Protocol,
		"baseUrl":       activeProfile.BaseURL,
		"model":         activeProfile.Model,
		"profiles":      profilesObj,
		"savedProfiles": savedList,
		"updatedAt":     st.UpdatedAt,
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
		provider := row.Provider
		if p := txt(r.body["provider"]); p != "" {
			provider = p
		}
		if !isValidLLMProvider(provider) {
			return apiError{400, "INVALID_LLM_SETTINGS", "provider must be a supported LLM provider"}
		}
		curProfile := profiles[provider]
		preset := workerconfig.LLMProviderPresets[provider]
		baseURLRaw := jsvalue.Trim(txt(r.body["baseUrl"]))
		if baseURLRaw == "" {
			baseURLRaw = curProfile.BaseURL
		}
		if baseURLRaw == "" {
			baseURLRaw = preset.BaseURL
		}
		normalizedBaseURL, okURL := validateLLMHTTPURL(baseURLRaw)
		if !okURL {
			return apiError{400, "INVALID_LLM_SETTINGS", "baseUrl must be a valid HTTP(S) URL"}
		}
		model := jsvalue.Trim(txt(r.body["model"]))
		if model == "" {
			model = curProfile.Model
		}
		if model == "" {
			model = preset.Model
		}
		if model == "" {
			return apiError{400, "INVALID_LLM_SETTINGS", "model must not be blank"}
		}
		protocol := txt(r.body["protocol"])
		if protocol == "" {
			protocol = curProfile.Protocol
		}
		if protocol == "" {
			protocol = preset.Protocol
		}
		if !isValidLLMProtocol(protocol) {
			return apiError{400, "INVALID_LLM_SETTINGS", "protocol must be chat-completions, responses, or anthropic-messages"}
		}

		nextAPIKey := curProfile.APIKey
		if rawKey, hasKey := r.body["apiKey"]; hasKey {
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

		nextEnabled := row.Enabled == 1
		if v, ok := r.body["enabled"].(bool); ok {
			nextEnabled = v
		}
		_, hasProvider := r.body["provider"]
		_, hasProtocol := r.body["protocol"]
		_, hasBaseURL := r.body["baseUrl"]
		_, hasModel := r.body["model"]
		_, hasAPIKey := r.body["apiKey"]
		changesProfile := hasProvider || hasProtocol || hasBaseURL || hasModel || hasAPIKey

		var nextActiveID *string
		if !changesProfile && row.ActiveProfileID != nil {
			v := *row.ActiveProfileID
			nextActiveID = &v
		}
		now := time.Now().Unix()
		encodedProfiles, err := json.Marshal(profiles)
		if err != nil {
			return err
		}
		nextEnabledInt := 0
		if nextEnabled {
			nextEnabledInt = 1
		}
		if err := tx.Model(&models.LLMSettings{}).Where("id = ?", 1).Updates(map[string]any{
			"enabled":           nextEnabledInt,
			"provider":          provider,
			"profiles_json":     string(encodedProfiles),
			"active_profile_id": nextActiveID,
			"updated_at":        now,
		}).Error; err != nil {
			return err
		}
		updated = llmSettingsState{
			Enabled:         nextEnabled,
			Provider:        provider,
			Profiles:        profiles,
			ActiveProfileID: nextActiveID,
			UpdatedAt:       now,
		}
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
	provider = txt(body["provider"])
	protocol = txt(body["protocol"])
	var okURL bool
	baseURL, okURL = validateLLMHTTPURL(txt(body["baseUrl"]))
	apiKey = jsvalue.Trim(txt(body["apiKey"]))
	profileID := txt(body["profileId"])

	if apiKey == "" && okURL {
		if profileID != "" {
			if saved, ok, gerr := s.getLLMSavedProfileDB(ctx, profileID); gerr == nil && ok {
				if (provider == "" || saved.Provider == provider) && strings.TrimRight(saved.BaseURL, "/") == baseURL {
					if k := jsvalue.Trim(saved.APIKey); k != "" {
						apiKey = k
					}
				}
			}
		}
		if apiKey == "" {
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
					candidates = append(candidates, st.Profiles[provider])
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
	}
	if !okURL {
		return "", "", "", "", apiError{400, "INVALID_LLM_SETTINGS", "baseUrl must be a valid HTTP(S) URL"}
	}
	if apiKey == "" {
		return "", "", "", "", apiError{400, "INVALID_LLM_SETTINGS", "apiKey must not be blank; enter it once or select a saved profile"}
	}
	return provider, protocol, baseURL, apiKey, nil
}

func (s *Server) createLLMSavedProfile(r *request) (any, error) {
	if err := s.requireAdmin(r.Context(), r.owner); err != nil {
		return nil, err
	}
	provider, protocol, baseURL, apiKey, err := s.resolveLLMCredentialInput(r.Context(), r.body)
	if err != nil {
		return nil, err
	}
	name := jsvalue.Trim(txt(r.body["name"]))
	model := jsvalue.Trim(txt(r.body["model"]))
	if name == "" {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "name must not be blank"}
	}
	if model == "" {
		return nil, apiError{400, "INVALID_LLM_SETTINGS", "model must not be blank"}
	}
	profileID := txt(r.body["profileId"])
	activate, _ := r.body["activate"].(bool)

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
				"name":       name,
				"provider":   provider,
				"protocol":   protocol,
				"base_url":   baseURL,
				"model":      model,
				"api_key":    apiKey,
				"updated_at": now,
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
				ID:        profileID,
				Name:      name,
				Provider:  provider,
				Protocol:  protocol,
				BaseURL:   baseURL,
				Model:     model,
				APIKey:    apiKey,
				CreatedAt: now,
				UpdatedAt: now,
			}
			if err := tx.Select("ID", "Name", "Provider", "Protocol", "BaseURL", "Model", "APIKey", "CreatedAt", "UpdatedAt").Create(&rec).Error; err != nil {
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
	if txt(r.body["profileId"]) != "" {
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
	if _, err := s.ensureLLMSettings(r.Context()); err != nil {
		return nil, err
	}
	if err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var dummy int
		if err := tx.Model(&models.LLMSettings{}).Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ?", 1).Select("id").Take(&dummy).Error; err != nil {
			return err
		}
		var provider string
		err := tx.Model(&models.LLMSavedProfile{}).Clauses(clause.Locking{Strength: "UPDATE"}).Where("id = ?", id).Select("provider").Take(&provider).Error
		if isNotFound(err) {
			return apiError{404, "LLM_PROFILE_NOT_FOUND", "The saved profile was not found"}
		}
		if err != nil {
			return err
		}
		now := time.Now().Unix()
		return tx.Model(&models.LLMSettings{}).Where("id = ?", 1).Updates(map[string]any{
			"active_profile_id": id,
			"provider":          provider,
			"updated_at":        now,
		}).Error
	}); err != nil {
		return nil, err
	}
	s.recordSecurityAuditEvent(r.Context(), r, r.owner, "llm.profile.activate", object{"profileId": id})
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
	if apiKey == "" {
		return headers
	}
	if protocol == "anthropic-messages" {
		headers["x-api-key"] = apiKey
		headers["anthropic-version"] = "2023-06-01"
	} else {
		headers["Authorization"] = "Bearer " + apiKey
	}
	return headers
}

func (s *Server) doLLMHTTP(ctx context.Context, method, target string, headers map[string]string, body any) (int, []byte, error) {
	timeout := time.Duration(s.cfg.LLM.RequestTimeoutMS) * time.Millisecond
	if timeout <= 0 {
		timeout = 60 * time.Second
	}
	maxBytes := int64(s.cfg.LLM.MaxResponseBytes)
	if maxBytes <= 0 {
		maxBytes = 2 << 20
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
	_, protocol, baseURL, apiKey, err := s.resolveLLMCredentialInput(r.Context(), r.body)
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
		return nil, apiError{502, "LLM_MODEL_LIST_FAILED", fmt.Sprintf("LLM model listing returned HTTP %d", status)}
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
	return object{"models": modelsOut}, nil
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
	status, raw, err := s.doLLMHTTP(r.Context(), http.MethodPost, endpoint, llmRequestHeaders(protocol, apiKey), payload)
	if err != nil {
		return nil, remapLLMUpstreamError(err, "LLM_CONNECTION_FAILED")
	}
	if status < 200 || status >= 300 {
		return nil, apiError{502, "LLM_CONNECTION_FAILED", fmt.Sprintf("LLM provider returned HTTP %d", status)}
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
			return object{"ok": true, "model": model}, nil
		}
		hasContent := jsvalue.Trim(txt(parsed["output_text"])) != ""
		for _, item := range outArr {
			m := obj(item)
			if m != nil && txt(m["type"]) == "message" {
				if parts, ok := m["content"].([]any); ok {
					for _, part := range parts {
						if pm := obj(part); pm != nil && txt(pm["text"]) != "" {
							hasContent = true
						}
					}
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
			return object{"ok": true, "model": model}, nil
		}
		hasContent := false
		for _, item := range arr {
			if m := obj(item); m != nil && txt(m["type"]) == "text" && jsvalue.Trim(txt(m["text"])) != "" {
				hasContent = true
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
			return object{"ok": true, "model": model}, nil
		}
		msg := obj(first["message"])
		if msg == nil || jsvalue.Trim(txt(msg["content"])) == "" {
			return nil, apiError{502, "LLM_CONNECTION_FAILED", "LLM provider returned an empty chat message"}
		}
	}
	return object{"ok": true, "model": model}, nil
}
