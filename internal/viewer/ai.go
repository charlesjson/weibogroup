package viewer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
	pb "weibogroup/rpc"
)

func (s *Server) registerAI() {
	if !s.groups["ai"] {
		return
	}
	s.route("ai", "POST", "/api/ui/ai/context", s.aiContext)
	s.route("ai", "POST", "/api/ui/ai/summary", s.aiSummary)
	s.route("ai", "POST", "/api/ui/ai/ask", s.aiAsk)
	s.route("ai", "GET", "/api/ui/ai/jobs/{id}", s.getAIJob)
	s.route("ai", "GET", "/api/ui/ai/history", s.listAIHistory)
	s.route("ai", "GET", "/api/ui/ai/history/{id}", s.getAIHistory)
	s.route("ai", "DELETE", "/api/ui/ai/history/{id}", s.deleteAIHistory)
	s.route("ai", "GET", "/api/admin/ai-jobs", s.listAdminAIJobs)

	s.route("ai", "GET", "/api/ui/ai/prompt-profiles", s.listAIPromptProfiles)
	s.route("ai", "POST", "/api/ui/ai/prompt-profiles", s.createAIPromptProfile)
	s.route("ai", "PATCH", "/api/ui/ai/prompt-profiles/{id}", s.updateAIPromptProfile)
	s.route("ai", "DELETE", "/api/ui/ai/prompt-profiles/{id}", s.deleteAIPromptProfile)

	s.route("ai", "POST", "/api/ui/ai/schedules", s.createAISchedule)
	s.route("ai", "GET", "/api/ui/ai/schedules", s.listAISchedules)
	s.route("ai", "PATCH", "/api/ui/ai/schedules/{id}", s.updateAISchedule)
	s.route("ai", "POST", "/api/ui/ai/schedules/{id}/trigger", s.triggerAISchedule)
	s.route("ai", "DELETE", "/api/ui/ai/schedules/{id}", s.deleteAISchedule)
	s.route("ai", "GET", "/api/ui/ai/schedules/{id}/runs", s.listAIScheduleRuns)

	s.route("ai", "POST", "/api/ui/accounts/{accountId}/groups/{groupId}/unread-summary", s.createUnreadSummary)
	s.route("ai", "GET", "/api/ui/ai/unread-summaries/{id}", s.getUnreadSummary)
}

func isUniqueViolation(err error) bool {
	return models.IsUniqueViolation(err, "") || (err != nil && strings.Contains(strings.ToLower(err.Error()), "duplicate"))
}

func formatNullableStrPtr(p *string) any {
	if p == nil {
		return nil
	}
	return *p
}

func formatNullableIntPtr(p *int) any {
	if p == nil {
		return nil
	}
	return int64(*p)
}

func formatNullableInt64Ptr(p *int64) any {
	if p == nil {
		return nil
	}
	return *p
}

func stringSliceToAny(vals []string) []any {
	out := make([]any, len(vals))
	for i, v := range vals {
		out[i] = v
	}
	return out
}

func hasNonNullJSON(raw []byte) bool {
	trimmed := bytes.TrimSpace(raw)
	return len(trimmed) > 0 && string(trimmed) != "null"
}

func extractUnreadThroughMessageID(snapshot []byte) (string, bool) {
	if !hasNonNullJSON(snapshot) {
		return "", false
	}
	var parsed struct {
		IDs []string `json:"ids"`
	}
	if err := json.Unmarshal(snapshot, &parsed); err != nil || len(parsed.IDs) == 0 {
		return "", false
	}
	return parsed.IDs[len(parsed.IDs)-1], true
}

func truncateRunesPtr(s *string, maxRunes int) *string {
	if s == nil {
		return nil
	}
	if utf8.RuneCountInString(*s) <= maxRunes {
		return s
	}
	count := 0
	for i := range *s {
		if count == maxRunes {
			v := (*s)[:i]
			return &v
		}
		count++
	}
	return s
}

func formatNullableJobParams(raw []byte) any {
	trimmed := strings.TrimSpace(string(raw))
	if trimmed == "" || trimmed == "null" {
		return nil
	}
	var p workerconfig.LLMJobParams
	if err := json.Unmarshal([]byte(trimmed), &p); err != nil {
		return nil
	}
	if p.Temperature == nil && p.MaxTokens == nil {
		return nil
	}
	return p
}

func findOwnedGroup(db *gorm.DB, owner, accountID, groupID string) (models.Group, bool, error) {
	var acc models.Account
	err := db.Select("account_id").Where(&models.Account{AccountID: accountID, OwnerUserID: owner}).Take(&acc).Error
	if isNotFound(err) {
		return models.Group{}, false, nil
	}
	if err != nil {
		return models.Group{}, false, err
	}
	var grp models.Group
	err = db.Where(&models.Group{AccountID: accountID, GroupID: groupID}).Take(&grp).Error
	if isNotFound(err) {
		return models.Group{}, false, nil
	}
	if err != nil {
		return models.Group{}, false, err
	}
	return grp, true, nil
}

type aiSelectableModel struct {
	ProfileID              string   `json:"profileId"`
	ProfileName            string   `json:"profileName"`
	Provider               string   `json:"provider"`
	TemplateID             *string  `json:"templateId"`
	ModelID                string   `json:"modelId"`
	ModelName              string   `json:"modelName"`
	Protocol               string   `json:"protocol"`
	SupportsReasoning      bool     `json:"supportsReasoning"`
	ReasoningWireMode      string   `json:"reasoningWireMode"`
	ReasoningEfforts       []string `json:"reasoningEfforts"`
	DefaultReasoningEffort *string  `json:"defaultReasoningEffort"`
	SupportsVision         bool     `json:"supportsVision"`
	ContextWindow          *int     `json:"contextWindow"`
	IsDefault              bool     `json:"isDefault"`
}

func makeSelectableModel(profileID, profileName, provider string, templateID *string, fallbackProtocol string, m workerconfig.LLMModelConfig, isDefault bool) aiSelectableModel {
	modelName := jsvalue.Trim(m.Name)
	if modelName == "" {
		modelName = m.ID
	}
	proto := m.Protocol
	if !isValidLLMProtocol(proto) {
		proto = fallbackProtocol
	}
	wireMode := m.ReasoningWireMode
	if !m.SupportsReasoning || !workerconfig.IsValidReasoningWireMode(wireMode) {
		wireMode = "none"
	}
	efforts := make([]string, 0, len(m.ReasoningEfforts))
	if m.SupportsReasoning {
		for _, e := range m.ReasoningEfforts {
			if workerconfig.IsValidReasoningEffort(e) {
				efforts = append(efforts, e)
			}
		}
	}
	var defEffort *string
	if m.SupportsReasoning && workerconfig.IsValidReasoningEffort(m.DefaultReasoningEffort) {
		v := m.DefaultReasoningEffort
		defEffort = &v
	}
	var ctxWin *int
	if m.ContextWindow > 0 {
		v := m.ContextWindow
		ctxWin = &v
	}
	var tid *string
	if templateID != nil && jsvalue.Trim(*templateID) != "" {
		v := jsvalue.Trim(*templateID)
		tid = &v
	}
	return aiSelectableModel{
		ProfileID:              profileID,
		ProfileName:            profileName,
		Provider:               provider,
		TemplateID:             tid,
		ModelID:                m.ID,
		ModelName:              modelName,
		Protocol:               proto,
		SupportsReasoning:      m.SupportsReasoning,
		ReasoningWireMode:      wireMode,
		ReasoningEfforts:       efforts,
		DefaultReasoningEffort: defEffort,
		SupportsVision:         m.SupportsVision,
		ContextWindow:          ctxWin,
		IsDefault:              isDefault,
	}
}

func buildAvailableAIModels(activeProfileID *string, llmCfg resolvedLLMConfig, saved []llmSavedProfile) []aiSelectableModel {
	out := make([]aiSelectableModel, 0)
	for _, p := range saved {
		if !p.Enabled {
			continue
		}
		if jsvalue.Trim(p.APIKey) == "" && templateRequiresAPIKey(p.Provider, p.TemplateID) {
			continue
		}
		pModels := p.Models
		if len(pModels) == 0 && jsvalue.Trim(p.Model) != "" {
			pModels = parseSavedProfileModels(nil, p.Provider, p.Model, p.Protocol)
		}
		for _, m := range pModels {
			if !m.Enabled || jsvalue.Trim(m.ID) == "" {
				continue
			}
			isDefault := activeProfileID != nil && *activeProfileID == p.ID && m.ID == p.Model
			out = append(out, makeSelectableModel(p.ID, p.Name, p.Provider, p.TemplateID, p.Protocol, m, isDefault))
		}
	}
	if len(saved) == 0 && llmCfg.Configured && jsvalue.Trim(llmCfg.Model) != "" {
		profileName := llmCfg.Provider
		var tid *string
		if tpl, ok := workerconfig.FindLLMProviderTemplate(llmCfg.Provider); ok {
			profileName = tpl.Name
			v := tpl.ID
			tid = &v
		}
		inferred := workerconfig.InferModelCapabilities(llmCfg.Provider, llmCfg.Model, llmCfg.Protocol)
		inferred.Enabled = true
		out = append(out, makeSelectableModel("default", profileName, llmCfg.Provider, tid, llmCfg.Protocol, inferred, true))
	}
	return out
}

func parseAISubmissionOverrides(body object) (profileID, model, reasoningEffort, paramsJSON string, err error) {
	if body == nil {
		return "", "", "", "", nil
	}
	profileID = jsvalue.Trim(txt(body["profileId"]))
	if profileID == "default" {
		profileID = ""
	}
	model = jsvalue.Trim(txt(body["model"]))
	if utf8.RuneCountInString(model) > 200 {
		return "", "", "", "", apiError{400, "INVALID_ANALYSIS_REQUEST", "model must be at most 200 characters"}
	}
	reasoningEffort = jsvalue.Trim(txt(body["reasoningEffort"]))
	if reasoningEffort != "" && !workerconfig.IsValidReasoningEffort(reasoningEffort) {
		return "", "", "", "", apiError{400, "INVALID_ANALYSIS_REQUEST", "reasoningEffort must be one of off, minimal, low, medium, high, or max"}
	}
	if rawParams, hasParams := body["params"]; hasParams && rawParams != nil {
		pm, ok := rawParams.(map[string]any)
		if !ok {
			return "", "", "", "", apiError{400, "INVALID_ANALYSIS_REQUEST", "params must be an object"}
		}
		var parsed workerconfig.LLMJobParams
		for k, v := range pm {
			if v == nil {
				continue
			}
			switch k {
			case "temperature":
				f, ok := v.(float64)
				if !ok || math.IsNaN(f) || math.IsInf(f, 0) || f < 0 || f > 2 {
					return "", "", "", "", apiError{400, "INVALID_ANALYSIS_REQUEST", "params.temperature must be a number between 0 and 2"}
				}
				parsed.Temperature = &f
			case "maxTokens":
				f, ok := v.(float64)
				if !ok || math.IsNaN(f) || math.IsInf(f, 0) || math.Trunc(f) != f || f < 128 || f > 384000 {
					return "", "", "", "", apiError{400, "INVALID_ANALYSIS_REQUEST", "params.maxTokens must be an integer between 128 and 384000"}
				}
				iv := int(f)
				parsed.MaxTokens = &iv
			default:
				return "", "", "", "", apiError{400, "INVALID_ANALYSIS_REQUEST", fmt.Sprintf("unsupported params field %q", k)}
			}
		}
		if parsed.Temperature != nil || parsed.MaxTokens != nil {
			encoded, merr := json.Marshal(parsed)
			if merr != nil {
				return "", "", "", "", merr
			}
			paramsJSON = string(encoded)
		}
	}
	return profileID, model, reasoningEffort, paramsJSON, nil
}

func formatAIJobBase(j models.AIAnalysisJob) object {
	return object{
		"id":                    j.ID,
		"kind":                  j.Kind,
		"status":                j.Status,
		"question":              formatNullableStrPtr(j.Question),
		"messageCount":          int64(j.MessageCount),
		"sampledMessageCount":   int64(j.SampledMessageCount),
		"processedChunks":       int64(j.ProcessedChunks),
		"totalChunks":           int64(j.TotalChunks),
		"usedMessageCount":      int64(j.UsedMessageCount),
		"truncated":             j.Truncated == 1,
		"profileId":             formatNullableStrPtr(j.ProfileID),
		"model":                 formatNullableStrPtr(j.Model),
		"reasoningEffort":       formatNullableStrPtr(j.ReasoningEffort),
		"reasoningContent":      formatNullableStrPtr(j.ReasoningContent),
		"params":                formatNullableJobParams(j.ParamsJSON),
		"thinkingDurationMs":    formatNullableInt64Ptr(j.ThinkingDurationMS),
		"content":               formatNullableStrPtr(j.Content),
		"errorCode":             formatNullableStrPtr(j.ErrorCode),
		"error":                 formatNullableStrPtr(j.Error),
		"promptTemplateId":      j.PromptTemplateID,
		"promptTemplateVersion": int64(j.PromptTemplateVersion),
		"promptProfileId":       formatNullableStrPtr(j.PromptProfileID),
		"promptProfileVersion":  formatNullableIntPtr(j.PromptProfileVersion),
		"promptProfileName":     formatNullableStrPtr(j.PromptProfileName),
		"startedAt":             formatNullableInt64Ptr(j.StartedAt),
		"finishedAt":            formatNullableInt64Ptr(j.FinishedAt),
	}
}

func publicAIAnalysisJob(j models.AIAnalysisJob, reused *bool) object {
	out := formatAIJobBase(j)
	if throughID, ok := extractUnreadThroughMessageID(j.UnreadSnapshot); ok {
		out["throughMessageId"] = throughID
	}
	if reused != nil {
		out["reused"] = *reused
	}
	return out
}

func publicAdminAIAnalysisJob(j models.AIAnalysisJob) object {
	j.Content = truncateRunesPtr(j.Content, 160)
	out := formatAIJobBase(j)
	out["accountId"] = j.AccountID
	out["groupId"] = j.GroupID
	out["fromDate"] = j.FromDate
	out["toDate"] = j.ToDate
	out["createdAt"] = j.CreatedAt
	out["contentIsPreview"] = true
	return out
}

func (s *Server) getAIJobForOwner(ctx context.Context, id, owner string) (models.AIAnalysisJob, bool, error) {
	var j models.AIAnalysisJob
	err := s.gdb(ctx).Where(&models.AIAnalysisJob{ID: id, OwnerUserID: owner}).Take(&j).Error
	if isNotFound(err) {
		return models.AIAnalysisJob{}, false, nil
	}
	if err != nil {
		return models.AIAnalysisJob{}, false, err
	}
	return j, true, nil
}

func (s *Server) getAIJobsForOwner(ctx context.Context, ids []string, owner string) (map[string]models.AIAnalysisJob, error) {
	out := make(map[string]models.AIAnalysisJob, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	var rows []models.AIAnalysisJob
	if err := s.gdb(ctx).
		Where(&models.AIAnalysisJob{OwnerUserID: owner}).
		Clauses(clause.IN{Column: clause.Column{Name: "id"}, Values: stringSliceToAny(ids)}).
		Find(&rows).Error; err != nil {
		return nil, err
	}
	for _, j := range rows {
		out[j.ID] = j
	}
	return out, nil
}

func (s *Server) aiContext(r *request) (any, error) {
	fromStr := txt(r.body["from"])
	toStr := txt(r.body["to"])
	fromTs, toTs, err := parseCalendarDayRange(fromStr, toStr, s.location)
	if err != nil {
		return nil, err
	}
	accountID := txt(r.body["accountId"])
	groupID := txt(r.body["groupId"])
	db := s.gdb(r.Context())
	grp, ok, err := findOwnedGroup(db, r.owner, accountID, groupID)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, apiError{404, "GROUP_NOT_FOUND", "The requested group was not found"}
	}

	filterCfg := s.loadMessageFilterConfig(r.Context(), r.owner)
	var totalCount int64
	countQ := db.Table("messages AS m").
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "m.account_id"}, Value: accountID}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "m.group_id"}, Value: groupID}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "m.is_deleted"}, Value: 0}).
		Where(clause.Gte{Column: clause.Column{Raw: true, Name: "m.message_time"}, Value: *fromTs}).
		Where(clause.Lte{Column: clause.Column{Raw: true, Name: "m.message_time"}, Value: *toTs})
	if err := applyMessageFilterToGorm(countQ, filterCfg, "m").
		Count(&totalCount).Error; err != nil {
		return nil, err
	}

	var sessions []models.CrawlSession
	if err := db.Model(&models.CrawlSession{}).
		Select("id", "gap_filled_at").
		Where(&models.CrawlSession{AccountID: accountID, GroupID: groupID}).
		Clauses(
			clause.Neq{Column: clause.Column{Name: "session_newest"}, Value: "0"},
			clause.Neq{Column: clause.Column{Name: "session_oldest"}, Value: "0"},
			clause.OrderBy{Columns: []clause.OrderByColumn{{Column: clause.Column{Name: "id"}}}},
		).
		Find(&sessions).Error; err != nil {
		return nil, err
	}
	var openGapCount int64
	for i := 1; i < len(sessions); i++ {
		if sessions[i].GapFilledAt == nil {
			openGapCount++
		}
	}

	llmCfg, err := s.resolveEffectiveLLM(r.Context())
	if err != nil {
		return nil, err
	}
	savedProfiles, err := s.listLLMSavedProfilesDB(r.Context())
	if err != nil {
		return nil, err
	}
	availableModels := buildAvailableAIModels(llmCfg.ActiveProfileID, llmCfg, savedProfiles)
	sampled := min(int(totalCount), s.cfg.LLM.MaxMessages)
	return object{
		"enabled":             llmCfg.Enabled,
		"provider":            llmCfg.Provider,
		"baseUrl":             llmCfg.BaseURL,
		"configured":          llmCfg.Configured || len(availableModels) > 0,
		"model":               llmCfg.Model,
		"activeProfileId":     llmCfg.ActiveProfileID,
		"availableModels":     availableModels,
		"groupName":           grp.Name,
		"from":                fromStr,
		"to":                  toStr,
		"messageCount":        totalCount,
		"sampledMessageCount": sampled,
		"truncated":           int(totalCount) > sampled,
		"openGapCount":        openGapCount,
	}, nil
}

func (s *Server) submitViaAnalysisRPC(r *request, kind, question string) (any, error) {
	profileID, model, reasoningEffort, paramsJSON, err := parseAISubmissionOverrides(r.body)
	if err != nil {
		return nil, err
	}
	if s.analysisRPC == nil {
		return nil, apiError{503, "AI_SERVICE_UNAVAILABLE", "Analysis service unavailable"}
	}
	reply, err := s.analysisRPC.Submit(r.Context(), &pb.SubmitRequest{
		OwnerUserId:     r.owner,
		Kind:            kind,
		AccountId:       txt(r.body["accountId"]),
		GroupId:         txt(r.body["groupId"]),
		From:            txt(r.body["from"]),
		To:              txt(r.body["to"]),
		Question:        question,
		AllowSend:       true,
		ProfileId:       profileID,
		Model:           model,
		ReasoningEffort: reasoningEffort,
		ParamsJson:      paramsJSON,
	})
	if err != nil || reply == nil {
		return nil, apiError{503, "AI_SERVICE_UNAVAILABLE", "Analysis service unavailable"}
	}
	if reply.JobId == "" {
		status := int(reply.StatusCode)
		if status == 0 {
			status = 503
		}
		code := reply.Code
		if code == "" {
			code = "AI_SERVICE_UNAVAILABLE"
		}
		msg := reply.Error
		if msg == "" {
			msg = "Submission failed"
		}
		return nil, apiError{status, code, msg}
	}
	job, ok, err := s.getAIJobForOwner(r.Context(), reply.JobId, r.owner)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, errors.New("submitted job is missing")
	}
	reused := reply.Reused
	r.status = 202
	return publicAIAnalysisJob(job, &reused), nil
}

func (s *Server) aiSummary(r *request) (any, error) {
	return s.submitViaAnalysisRPC(r, "summary", "")
}

func (s *Server) aiAsk(r *request) (any, error) {
	question := jsvalue.Trim(txt(r.body["question"]))
	if question == "" {
		return nil, apiError{400, "QUESTION_REQUIRED", "question is required"}
	}
	return s.submitViaAnalysisRPC(r, "ask", question)
}

func (s *Server) getAIJob(r *request) (any, error) {
	job, ok, err := s.getAIJobForOwner(r.Context(), r.PathValue("id"), r.owner)
	if err != nil {
		return nil, err
	}
	if !ok {
		return nil, apiError{404, "AI_ANALYSIS_JOB_NOT_FOUND", "The analysis job was not found"}
	}
	return publicAIAnalysisJob(job, nil), nil
}

func (s *Server) listAdminAIJobs(r *request) (any, error) {
	limit := r.num("limit", 50)
	if limit < 1 {
		limit = 1
	} else if limit > 200 {
		limit = 200
	}
	offset := r.num("offset", 0)
	if offset < 0 {
		offset = 0
	}
	filter := &models.AIAnalysisJob{
		OwnerUserID: r.owner,
		Kind:        r.q.Get("kind"),
		Status:      r.q.Get("status"),
	}
	q := s.gdb(r.Context()).Model(&models.AIAnalysisJob{}).Where(filter)
	var total int64
	if err := q.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		return nil, err
	}
	var rows []models.AIAnalysisJob
	if err := q.Session(&gorm.Session{}).
		Omit("unread_snapshot").
		Clauses(clause.OrderBy{Columns: []clause.OrderByColumn{
			{Column: clause.Column{Name: "created_at"}, Desc: true},
			{Column: clause.Column{Name: "id"}, Desc: true},
		}}).
		Limit(limit).
		Offset(offset).
		Find(&rows).Error; err != nil {
		return nil, err
	}
	jobs := make([]object, 0, len(rows))
	for _, j := range rows {
		jobs = append(jobs, publicAdminAIAnalysisJob(j))
	}
	return object{"total": int(total), "jobs": jobs}, nil
}
