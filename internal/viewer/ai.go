package viewer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
	pb "weibogroup/rpc"
)

const historicalSummaryMessageLimit = 100000

var (
	aiCitationPattern   = regexp.MustCompile(`\[([0-9]+(?:[，,\s|｜]+[0-9]+)*)\]`)
	aiCitationIDPattern = regexp.MustCompile(`[0-9]+`)
	aiDailyTimePattern  = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)
	aiHistoryIDPattern  = regexp.MustCompile(`^[0-9a-fA-F-]{36}$`)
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

func formatNullableText(ns sql.NullString) any {
	if !ns.Valid {
		return nil
	}
	return ns.String
}

func formatNullableInt(ni sql.NullInt64) any {
	if !ni.Valid {
		return nil
	}
	return ni.Int64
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

type aiJobRow struct {
	ID                    string         `gorm:"column:id"`
	AccountID             string         `gorm:"column:account_id"`
	GroupID               string         `gorm:"column:group_id"`
	FromDate              string         `gorm:"column:from_date"`
	ToDate                string         `gorm:"column:to_date"`
	Kind                  string         `gorm:"column:kind"`
	Status                string         `gorm:"column:status"`
	Question              sql.NullString `gorm:"column:question"`
	MessageCount          int64          `gorm:"column:message_count"`
	SampledMessageCount   int64          `gorm:"column:sampled_message_count"`
	ProcessedChunks       int64          `gorm:"column:processed_chunks"`
	TotalChunks           int64          `gorm:"column:total_chunks"`
	UsedMessageCount      int64          `gorm:"column:used_message_count"`
	Truncated             bool           `gorm:"column:truncated"`
	ProfileID             sql.NullString `gorm:"column:profile_id"`
	Model                 sql.NullString `gorm:"column:model"`
	ReasoningEffort       sql.NullString `gorm:"column:reasoning_effort"`
	ReasoningContent      sql.NullString `gorm:"column:reasoning_content"`
	ParamsJSON            []byte         `gorm:"column:params_json"`
	ThinkingDurationMS    sql.NullInt64  `gorm:"column:thinking_duration_ms"`
	Content               sql.NullString `gorm:"column:content"`
	ErrorCode             sql.NullString `gorm:"column:error_code"`
	Error                 sql.NullString `gorm:"column:error"`
	PromptTemplateID      string         `gorm:"column:prompt_template_id"`
	PromptTemplateVersion int64          `gorm:"column:prompt_template_version"`
	PromptProfileID       sql.NullString `gorm:"column:prompt_profile_id"`
	PromptProfileVersion  sql.NullInt64  `gorm:"column:prompt_profile_version"`
	PromptProfileName     sql.NullString `gorm:"column:prompt_profile_name"`
	CreatedAt             int64          `gorm:"column:created_at"`
	StartedAt             sql.NullInt64  `gorm:"column:started_at"`
	FinishedAt            sql.NullInt64  `gorm:"column:finished_at"`
	ThroughMessageID      sql.NullString `gorm:"column:through_message_id"`
}

const aiJobSelectColumns = `id, account_id, group_id, from_date, to_date, kind, status, question,
	message_count, sampled_message_count, processed_chunks, total_chunks, used_message_count,
	truncated = 1 AS truncated, profile_id, model, reasoning_effort, reasoning_content, params_json,
	thinking_duration_ms, content, error_code, error, prompt_template_id, prompt_template_version,
	prompt_profile_id, prompt_profile_version, prompt_profile_name, created_at, started_at, finished_at,
	unread_snapshot->'ids'->>-1 AS through_message_id`

func formatAIJobBase(j aiJobRow) object {
	return object{
		"id":                    j.ID,
		"kind":                  j.Kind,
		"status":                j.Status,
		"question":              formatNullableText(j.Question),
		"messageCount":          j.MessageCount,
		"sampledMessageCount":   j.SampledMessageCount,
		"processedChunks":       j.ProcessedChunks,
		"totalChunks":           j.TotalChunks,
		"usedMessageCount":      j.UsedMessageCount,
		"truncated":             j.Truncated,
		"profileId":             formatNullableText(j.ProfileID),
		"model":                 formatNullableText(j.Model),
		"reasoningEffort":       formatNullableText(j.ReasoningEffort),
		"reasoningContent":      formatNullableText(j.ReasoningContent),
		"params":                formatNullableJobParams(j.ParamsJSON),
		"thinkingDurationMs":    formatNullableInt(j.ThinkingDurationMS),
		"content":               formatNullableText(j.Content),
		"errorCode":             formatNullableText(j.ErrorCode),
		"error":                 formatNullableText(j.Error),
		"promptTemplateId":      j.PromptTemplateID,
		"promptTemplateVersion": j.PromptTemplateVersion,
		"promptProfileId":       formatNullableText(j.PromptProfileID),
		"promptProfileVersion":  formatNullableInt(j.PromptProfileVersion),
		"promptProfileName":     formatNullableText(j.PromptProfileName),
		"startedAt":             formatNullableInt(j.StartedAt),
		"finishedAt":            formatNullableInt(j.FinishedAt),
	}
}

func publicAIAnalysisJob(j aiJobRow, reused *bool) object {
	out := formatAIJobBase(j)
	if j.ThroughMessageID.Valid {
		out["throughMessageId"] = j.ThroughMessageID.String
	}
	if reused != nil {
		out["reused"] = *reused
	}
	return out
}

func publicAdminAIAnalysisJob(j aiJobRow) object {
	out := formatAIJobBase(j)
	out["accountId"] = j.AccountID
	out["groupId"] = j.GroupID
	out["fromDate"] = j.FromDate
	out["toDate"] = j.ToDate
	out["createdAt"] = j.CreatedAt
	out["startedAt"] = formatNullableInt(j.StartedAt)
	out["finishedAt"] = formatNullableInt(j.FinishedAt)
	out["contentIsPreview"] = true
	return out
}

func (s *Server) getAIJobForOwner(ctx context.Context, id, owner string) (aiJobRow, bool, error) {
	var j aiJobRow
	err := s.gdb(ctx).Model(&models.AIAnalysisJob{}).
		Where("id = ? AND owner_user_id = ?", id, owner).
		Select(aiJobSelectColumns).
		Take(&j).Error
	if isNotFound(err) {
		return aiJobRow{}, false, nil
	}
	if err != nil {
		return aiJobRow{}, false, err
	}
	return j, true, nil
}

func (s *Server) getAIJobsForOwner(ctx context.Context, ids []string, owner string) (map[string]aiJobRow, error) {
	out := make(map[string]aiJobRow, len(ids))
	if len(ids) == 0 {
		return out, nil
	}
	var rows []aiJobRow
	if err := s.gdb(ctx).Model(&models.AIAnalysisJob{}).
		Where("owner_user_id = ? AND id IN ?", owner, ids).
		Select(aiJobSelectColumns).
		Scan(&rows).Error; err != nil {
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
	var groupName string
	err = db.Table("groups AS g").
		Joins("JOIN accounts AS a ON a.account_id = g.account_id").
		Where("g.account_id = ? AND g.group_id = ? AND a.owner_user_id = ?", accountID, groupID, r.owner).
		Select("g.name").
		Take(&groupName).Error
	if isNotFound(err) {
		return nil, apiError{404, "GROUP_NOT_FOUND", "The requested group was not found"}
	}
	if err != nil {
		return nil, err
	}

	var totalCount int64
	if err := db.Table("messages AS m").
		Joins("JOIN accounts AS a ON a.account_id = m.account_id").
		Where("a.owner_user_id = ? AND m.account_id = ? AND m.group_id = ? AND m.is_deleted = 0 AND m.message_time >= ? AND m.message_time <= ?", r.owner, accountID, groupID, *fromTs, *toTs).
		Count(&totalCount).Error; err != nil {
		return nil, err
	}

	sub := db.Session(&gorm.Session{NewDB: true}).Model(&models.CrawlSession{}).
		Select("crawl_sessions.gap_filled_at, row_number() OVER (PARTITION BY crawl_sessions.account_id, crawl_sessions.group_id ORDER BY crawl_sessions.id ASC) AS rn").
		Joins("JOIN accounts AS a ON a.account_id = crawl_sessions.account_id").
		Where("crawl_sessions.account_id = ? AND crawl_sessions.group_id = ? AND a.owner_user_id = ? AND crawl_sessions.session_newest <> '0' AND crawl_sessions.session_oldest <> '0'", accountID, groupID, r.owner)
	var openGapCount int64
	if err := db.Table("(?) AS t", sub).
		Where("rn > 1 AND gap_filled_at IS NULL").
		Count(&openGapCount).Error; err != nil {
		return nil, err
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
		"groupName":           groupName,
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
	q := s.gdb(r.Context()).Model(&models.AIAnalysisJob{}).Where("owner_user_id = ?", r.owner)
	if k := r.q.Get("kind"); k != "" {
		q = q.Where("kind = ?", k)
	}
	if st := r.q.Get("status"); st != "" {
		q = q.Where("status = ?", st)
	}
	var total int64
	if err := q.Count(&total).Error; err != nil {
		return nil, err
	}
	var rows []aiJobRow
	if err := q.Select(`id, account_id, group_id, from_date, to_date, kind, status, question,
		message_count, sampled_message_count, processed_chunks, total_chunks, used_message_count,
		truncated = 1 AS truncated, profile_id, model, reasoning_effort, reasoning_content, params_json,
		thinking_duration_ms, left(content, 160) AS content, error_code, error, prompt_template_id, prompt_template_version,
		prompt_profile_id, prompt_profile_version, prompt_profile_name, created_at, started_at, finished_at,
		NULL::text AS through_message_id`).
		Order("created_at DESC, id DESC").
		Limit(limit).
		Offset(offset).
		Scan(&rows).Error; err != nil {
		return nil, err
	}
	jobs := make([]object, 0, len(rows))
	for _, j := range rows {
		jobs = append(jobs, publicAdminAIAnalysisJob(j))
	}
	return object{"total": int(total), "jobs": jobs}, nil
}

type aiPromptProfileRow struct {
	ID            string `gorm:"column:id"`
	OwnerUserID   string `gorm:"column:owner_user_id"`
	Name          string `gorm:"column:name"`
	PromptOverlay string `gorm:"column:prompt_overlay"`
	Version       int    `gorm:"column:version"`
	IsDefault     bool   `gorm:"column:is_default"`
	CreatedAt     int64  `gorm:"column:created_at"`
	UpdatedAt     int64  `gorm:"column:updated_at"`
}

func publicPromptProfile(p aiPromptProfileRow) object {
	return object{
		"id":            p.ID,
		"ownerUserId":   p.OwnerUserID,
		"name":          p.Name,
		"promptOverlay": p.PromptOverlay,
		"version":       p.Version,
		"isDefault":     p.IsDefault,
		"createdAt":     p.CreatedAt,
		"updatedAt":     p.UpdatedAt,
	}
}

const aiPromptProfileSelectCols = `id, owner_user_id, name, prompt_overlay, version, is_default = 1 AS is_default, created_at, updated_at`

func normalizePromptProfileInput(name, overlay string) (string, string, error) {
	n := jsvalue.Trim(name)
	o := jsvalue.Trim(overlay)
	if n == "" || utf8.RuneCountInString(n) > 80 {
		return "", "", errors.New("prompt profile name must be 1-80 characters")
	}
	if utf8.RuneCountInString(o) > 2000 {
		return "", "", errors.New("prompt profile overlay must be at most 2000 characters")
	}
	return n, o, nil
}

func (s *Server) listAIPromptProfiles(r *request) (any, error) {
	var rows []aiPromptProfileRow
	if err := s.gdb(r.Context()).Model(&models.AIPromptProfile{}).
		Where("owner_user_id = ?", r.owner).
		Select(aiPromptProfileSelectCols).
		Order("name ASC").
		Scan(&rows).Error; err != nil {
		return nil, err
	}
	profiles := make([]object, 0, len(rows))
	for _, p := range rows {
		profiles = append(profiles, publicPromptProfile(p))
	}
	return object{"profiles": profiles}, nil
}

func (s *Server) createAIPromptProfile(r *request) (any, error) {
	name, overlay, err := normalizePromptProfileInput(txt(r.body["name"]), txt(r.body["promptOverlay"]))
	if err != nil {
		return nil, apiError{400, "INVALID_AI_PROMPT_PROFILE", err.Error()}
	}
	isDefault, _ := r.body["isDefault"].(bool)
	var created object
	err = s.txGorm(r.Context(), func(tx *gorm.DB) error {
		now := time.Now().Unix()
		if isDefault {
			if err := tx.Model(&models.AIPromptProfile{}).Where("owner_user_id = ?", r.owner).Updates(map[string]any{"is_default": 0, "updated_at": now}).Error; err != nil {
				return err
			}
		}
		defInt := 0
		if isDefault {
			defInt = 1
		}
		id := uuid.NewString()
		rec := models.AIPromptProfile{
			ID:            id,
			OwnerUserID:   r.owner,
			Name:          name,
			PromptOverlay: overlay,
			Version:       1,
			IsDefault:     defInt,
			CreatedAt:     now,
			UpdatedAt:     now,
		}
		if err := tx.Select("ID", "OwnerUserID", "Name", "PromptOverlay", "Version", "IsDefault", "CreatedAt", "UpdatedAt").Create(&rec).Error; err != nil {
			if isUniqueViolation(err) {
				return apiError{409, "AI_PROMPT_PROFILE_CONFLICT", "A prompt profile with this name already exists"}
			}
			return err
		}
		created = publicPromptProfile(aiPromptProfileRow{
			ID:            id,
			OwnerUserID:   r.owner,
			Name:          name,
			PromptOverlay: overlay,
			Version:       1,
			IsDefault:     isDefault,
			CreatedAt:     now,
			UpdatedAt:     now,
		})
		return nil
	})
	if err != nil {
		return nil, err
	}
	r.status = 201
	return created, nil
}

func (s *Server) updateAIPromptProfile(r *request) (any, error) {
	id := r.PathValue("id")
	var updated object
	err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var cur models.AIPromptProfile
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("id = ? AND owner_user_id = ?", id, r.owner).
			Take(&cur).Error
		if isNotFound(err) {
			return apiError{404, "AI_PROMPT_PROFILE_NOT_FOUND", "The prompt profile was not found"}
		}
		if err != nil {
			return err
		}

		nextName := cur.Name
		if rawName, hasName := r.body["name"]; hasName {
			n, _, nerr := normalizePromptProfileInput(txt(rawName), cur.PromptOverlay)
			if nerr != nil {
				return apiError{400, "INVALID_AI_PROMPT_PROFILE", nerr.Error()}
			}
			nextName = n
		}
		nextOverlay := cur.PromptOverlay
		if rawOverlay, hasOverlay := r.body["promptOverlay"]; hasOverlay {
			_, o, oerr := normalizePromptProfileInput(nextName, txt(rawOverlay))
			if oerr != nil {
				return apiError{400, "INVALID_AI_PROMPT_PROFILE", oerr.Error()}
			}
			nextOverlay = o
		}
		nextVersion := cur.Version
		if nextOverlay != cur.PromptOverlay {
			nextVersion++
		}
		nextDef := cur.IsDefault
		now := time.Now().Unix()
		if v, hasDef := r.body["isDefault"].(bool); hasDef {
			if v {
				nextDef = 1
				if err := tx.Model(&models.AIPromptProfile{}).Where("owner_user_id = ?", r.owner).Updates(map[string]any{"is_default": 0, "updated_at": now}).Error; err != nil {
					return err
				}
			} else {
				nextDef = 0
			}
		}

		if err := tx.Model(&models.AIPromptProfile{}).Where("id = ? AND owner_user_id = ?", id, r.owner).Updates(map[string]any{
			"name":           nextName,
			"prompt_overlay": nextOverlay,
			"version":        nextVersion,
			"is_default":     nextDef,
			"updated_at":     now,
		}).Error; err != nil {
			if isUniqueViolation(err) {
				return apiError{409, "AI_PROMPT_PROFILE_CONFLICT", "A prompt profile with this name already exists"}
			}
			return err
		}
		updated = publicPromptProfile(aiPromptProfileRow{
			ID:            cur.ID,
			OwnerUserID:   cur.OwnerUserID,
			Name:          nextName,
			PromptOverlay: nextOverlay,
			Version:       nextVersion,
			IsDefault:     nextDef == 1,
			CreatedAt:     cur.CreatedAt,
			UpdatedAt:     now,
		})
		return nil
	})
	if err != nil {
		return nil, err
	}
	return updated, nil
}

func (s *Server) deleteAIPromptProfile(r *request) (any, error) {
	res := s.gdb(r.Context()).Where("id = ? AND owner_user_id = ?", r.PathValue("id"), r.owner).Delete(&models.AIPromptProfile{})
	if res.Error != nil {
		return nil, res.Error
	}
	if res.RowsAffected == 0 {
		return nil, apiError{404, "AI_PROMPT_PROFILE_NOT_FOUND", "The prompt profile was not found"}
	}
	r.status = 204
	return nil, nil
}

func localScheduleClock(epochSeconds int64, loc *time.Location) (dateStr, timeStr string) {
	t := time.Unix(epochSeconds, 0).In(loc)
	return t.Format(time.DateOnly), t.Format("15:04")
}

func addCalendarDays(dateStr string, days int) (string, error) {
	t, err := time.Parse(time.DateOnly, dateStr)
	if err != nil {
		return "", err
	}
	return t.AddDate(0, 0, days).Format(time.DateOnly), nil
}

func initialNextRunDate(epochSeconds int64, loc *time.Location, scheduledTime string) (string, error) {
	dateStr, timeStr := localScheduleClock(epochSeconds, loc)
	if timeStr >= scheduledTime {
		return addCalendarDays(dateStr, 1)
	}
	return dateStr, nil
}

type aiScheduleRow struct {
	ID              string         `gorm:"column:id"`
	OwnerUserID     string         `gorm:"column:owner_user_id"`
	AccountID       string         `gorm:"column:account_id"`
	GroupID         string         `gorm:"column:group_id"`
	Enabled         bool           `gorm:"column:enabled"`
	TimeZone        string         `gorm:"column:time_zone"`
	ScheduledTime   string         `gorm:"column:scheduled_time"`
	Prompt          sql.NullString `gorm:"column:prompt"`
	PromptProfileID sql.NullString `gorm:"column:prompt_profile_id"`
	NextRunDate     string         `gorm:"column:next_run_date"`
	CreatedAt       int64          `gorm:"column:created_at"`
	UpdatedAt       int64          `gorm:"column:updated_at"`
}

func publicAISchedule(sc aiScheduleRow) object {
	return object{
		"id":              sc.ID,
		"accountId":       sc.AccountID,
		"groupId":         sc.GroupID,
		"enabled":         sc.Enabled,
		"time":            sc.ScheduledTime,
		"timezone":        sc.TimeZone,
		"prompt":          formatNullableText(sc.Prompt),
		"promptProfileId": formatNullableText(sc.PromptProfileID),
		"nextRunDate":     sc.NextRunDate,
		"createdAt":       sc.CreatedAt,
		"updatedAt":       sc.UpdatedAt,
	}
}

const aiScheduleColumns = `id, owner_user_id, account_id, group_id, enabled = 1 AS enabled, time_zone, scheduled_time, prompt, prompt_profile_id, next_run_date, created_at, updated_at`

func (s *Server) currentEpoch(ctx context.Context) (int64, error) {
	return dbNowEpoch(ctx, s.gdb(ctx))
}

func parseScheduleLocation(tz string) (*time.Location, error) {
	loc, err := (workerconfig.Application{Config: workerconfig.Config{Timezone: tz}}).Location()
	if err != nil {
		return nil, apiError{400, "INVALID_TIMEZONE", "timezone must be a valid IANA time zone"}
	}
	return loc, nil
}

func requireOwnedPromptProfile(db *gorm.DB, id, owner string) error {
	var count int64
	if err := db.Model(&models.AIPromptProfile{}).Where("id = ? AND owner_user_id = ?", id, owner).Limit(1).Count(&count).Error; err != nil {
		return err
	}
	if count == 0 {
		return apiError{404, "AI_PROMPT_PROFILE_NOT_FOUND", "The prompt profile was not found"}
	}
	return nil
}

func (s *Server) createAISchedule(r *request) (any, error) {
	accountID := txt(r.body["accountId"])
	groupID := txt(r.body["groupId"])
	if _, err := s.requireOwnedGroupName(r.Context(), r.owner, accountID, groupID); err != nil {
		if ae, ok := err.(apiError); ok && ae.code == "GROUP_NOT_FOUND" {
			return nil, apiError{404, "GROUP_NOT_FOUND", "The group was not found"}
		}
		return nil, err
	}
	tz := jsvalue.Trim(txt(r.body["timezone"]))
	if tz == "" {
		tz = s.cfg.Timezone
	}
	loc, err := parseScheduleLocation(tz)
	if err != nil {
		return nil, err
	}
	schedTime := txt(r.body["time"])
	if schedTime == "" {
		schedTime = "00:10"
	}
	if !aiDailyTimePattern.MatchString(schedTime) {
		return nil, apiError{400, "INVALID_SCHEDULE_TIME", "time must be a daily HH:mm value"}
	}
	prompt := jsvalue.Trim(txt(r.body["prompt"]))
	promptProfileID := jsvalue.Trim(txt(r.body["promptProfileId"]))
	db := s.gdb(r.Context())
	if promptProfileID != "" {
		if err := requireOwnedPromptProfile(db, promptProfileID, r.owner); err != nil {
			return nil, err
		}
	}
	now, err := s.currentEpoch(r.Context())
	if err != nil {
		return nil, err
	}
	nextRunDate, err := initialNextRunDate(now, loc, schedTime)
	if err != nil {
		return nil, err
	}
	localNow := time.Now().Unix()
	id := uuid.NewString()
	rec := models.AISummarySchedule{
		ID:              id,
		OwnerUserID:     r.owner,
		AccountID:       accountID,
		GroupID:         groupID,
		Enabled:         1,
		TimeZone:        tz,
		ScheduledTime:   schedTime,
		Prompt:          optStrPtr(prompt),
		PromptProfileID: optStrPtr(promptProfileID),
		NextRunDate:     nextRunDate,
		CreatedAt:       localNow,
		UpdatedAt:       localNow,
	}
	if err := db.Select("ID", "OwnerUserID", "AccountID", "GroupID", "Enabled", "TimeZone", "ScheduledTime", "Prompt", "PromptProfileID", "NextRunDate", "CreatedAt", "UpdatedAt").Create(&rec).Error; err != nil {
		return nil, err
	}
	var promptNS, profNS sql.NullString
	if prompt != "" {
		promptNS = sql.NullString{String: prompt, Valid: true}
	}
	if promptProfileID != "" {
		profNS = sql.NullString{String: promptProfileID, Valid: true}
	}
	r.status = 201
	return publicAISchedule(aiScheduleRow{
		ID:              id,
		OwnerUserID:     r.owner,
		AccountID:       accountID,
		GroupID:         groupID,
		Enabled:         true,
		TimeZone:        tz,
		ScheduledTime:   schedTime,
		Prompt:          promptNS,
		PromptProfileID: profNS,
		NextRunDate:     nextRunDate,
		CreatedAt:       localNow,
		UpdatedAt:       localNow,
	}), nil
}

func (s *Server) listAISchedules(r *request) (any, error) {
	q := s.gdb(r.Context()).Model(&models.AISummarySchedule{}).Where("owner_user_id = ?", r.owner)
	if acc := r.q.Get("accountId"); acc != "" {
		q = q.Where("account_id = ?", acc)
	}
	if grp := r.q.Get("groupId"); grp != "" {
		q = q.Where("group_id = ?", grp)
	}
	var rows []aiScheduleRow
	if err := q.Select(aiScheduleColumns).Order("scheduled_time ASC, updated_at DESC, id ASC").Scan(&rows).Error; err != nil {
		return nil, err
	}
	list := make([]object, 0, len(rows))
	for _, sc := range rows {
		list = append(list, publicAISchedule(sc))
	}
	return object{"schedules": list}, nil
}

func (s *Server) updateAISchedule(r *request) (any, error) {
	id := r.PathValue("id")
	var out object
	err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var existing aiScheduleRow
		err := tx.Model(&models.AISummarySchedule{}).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("id = ? AND owner_user_id = ?", id, r.owner).
			Select(aiScheduleColumns).
			Take(&existing).Error
		if isNotFound(err) {
			return apiError{404, "AI_SUMMARY_SCHEDULE_NOT_FOUND", "The summary schedule was not found"}
		}
		if err != nil {
			return err
		}

		tz := existing.TimeZone
		if rawTZ, has := r.body["timezone"]; has && rawTZ != nil {
			tz = jsvalue.Trim(txt(rawTZ))
		}
		loc, err := parseScheduleLocation(tz)
		if err != nil {
			return err
		}
		schedTime := existing.ScheduledTime
		if rawTime, has := r.body["time"]; has && rawTime != nil {
			schedTime = txt(rawTime)
		}
		if !aiDailyTimePattern.MatchString(schedTime) {
			return apiError{400, "INVALID_SCHEDULE_TIME", "time must be a daily HH:mm value"}
		}
		nextEnabled := existing.Enabled
		if v, has := r.body["enabled"].(bool); has {
			nextEnabled = v
		}
		timingChanged := tz != existing.TimeZone || schedTime != existing.ScheduledTime
		reenabled := nextEnabled && !existing.Enabled
		shouldResetNextRun := timingChanged || reenabled

		now, err := s.currentEpoch(r.Context())
		if err != nil {
			return err
		}
		nextRunDate := existing.NextRunDate
		if shouldResetNextRun {
			nextRunDate, err = initialNextRunDate(now, loc, schedTime)
			if err != nil {
				return err
			}
		}

		nextPrompt := existing.Prompt
		if rawPrompt, has := r.body["prompt"]; has {
			trimmed := jsvalue.Trim(txt(rawPrompt))
			if rawPrompt == nil || trimmed == "" {
				nextPrompt = sql.NullString{}
			} else {
				nextPrompt = sql.NullString{String: trimmed, Valid: true}
			}
		}
		nextProfileID := existing.PromptProfileID
		if rawPID, has := r.body["promptProfileId"]; has {
			trimmed := jsvalue.Trim(txt(rawPID))
			if rawPID == nil || trimmed == "" {
				nextProfileID = sql.NullString{}
			} else {
				if err := requireOwnedPromptProfile(tx, trimmed, r.owner); err != nil {
					return err
				}
				nextProfileID = sql.NullString{String: trimmed, Valid: true}
			}
		}
		enabledInt := 0
		if nextEnabled {
			enabledInt = 1
		}
		localNow := time.Now().Unix()
		if err := tx.Model(&models.AISummarySchedule{}).
			Where("id = ? AND owner_user_id = ?", id, r.owner).
			Updates(map[string]any{
				"enabled":           enabledInt,
				"time_zone":         tz,
				"scheduled_time":    schedTime,
				"prompt":            nextPrompt,
				"prompt_profile_id": nextProfileID,
				"next_run_date":     nextRunDate,
				"updated_at":        localNow,
			}).Error; err != nil {
			return err
		}
		if timingChanged || !nextEnabled {
			if err := tx.Model(&models.AISummaryScheduleRun{}).
				Where("schedule_id = ? AND status = 'pending'", id).
				Updates(map[string]any{
					"status":     "cancelled",
					"updated_at": now,
					"error":      "The schedule was changed or disabled before this run was submitted.",
				}).Error; err != nil {
				return err
			}
		}
		out = publicAISchedule(aiScheduleRow{
			ID:              existing.ID,
			OwnerUserID:     existing.OwnerUserID,
			AccountID:       existing.AccountID,
			GroupID:         existing.GroupID,
			Enabled:         nextEnabled,
			TimeZone:        tz,
			ScheduledTime:   schedTime,
			Prompt:          nextPrompt,
			PromptProfileID: nextProfileID,
			NextRunDate:     nextRunDate,
			CreatedAt:       existing.CreatedAt,
			UpdatedAt:       localNow,
		})
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (s *Server) deleteAISchedule(r *request) (any, error) {
	res := s.gdb(r.Context()).Where("id = ? AND owner_user_id = ?", r.PathValue("id"), r.owner).Delete(&models.AISummarySchedule{})
	if res.Error != nil {
		return nil, res.Error
	}
	if res.RowsAffected == 0 {
		return nil, apiError{404, "AI_SUMMARY_SCHEDULE_NOT_FOUND", "The summary schedule was not found"}
	}
	r.status = 204
	return nil, nil
}

type aiScheduleRunRow struct {
	ID          string         `gorm:"column:id"`
	ScheduleID  string         `gorm:"column:schedule_id"`
	RunDate     string         `gorm:"column:run_date"`
	SummaryDate string         `gorm:"column:summary_date"`
	Status      string         `gorm:"column:status"`
	JobID       sql.NullString `gorm:"column:job_id"`
	Attempts    int            `gorm:"column:attempts"`
	Error       sql.NullString `gorm:"column:error"`
}

func formatAIScheduleRun(run aiScheduleRunRow, job *aiJobRow) object {
	var jobObj any
	if job != nil {
		jobObj = publicAIAnalysisJob(*job, nil)
	}
	return object{
		"id":          run.ID,
		"runDate":     run.RunDate,
		"summaryDate": run.SummaryDate,
		"status":      run.Status,
		"attempts":    run.Attempts,
		"error":       formatNullableText(run.Error),
		"job":         jobObj,
	}
}

func (s *Server) publicAIScheduleRun(ctx context.Context, owner string, run aiScheduleRunRow) (object, error) {
	var job *aiJobRow
	if run.JobID.Valid && run.JobID.String != "" {
		if j, ok, err := s.getAIJobForOwner(ctx, run.JobID.String, owner); err == nil && ok {
			job = &j
		} else if err != nil {
			return nil, err
		}
	}
	return formatAIScheduleRun(run, job), nil
}

func (s *Server) triggerAISchedule(r *request) (any, error) {
	id := r.PathValue("id")
	var enabledInt int
	err := s.gdb(r.Context()).Model(&models.AISummarySchedule{}).
		Where("id = ? AND owner_user_id = ?", id, r.owner).
		Select("enabled").
		Take(&enabledInt).Error
	if isNotFound(err) {
		return nil, apiError{404, "AI_SUMMARY_SCHEDULE_NOT_FOUND", "The summary schedule was not found"}
	}
	if err != nil {
		return nil, err
	}
	if enabledInt != 1 {
		return nil, apiError{409, "AI_SUMMARY_SCHEDULE_DISABLED", "Enable the summary schedule before triggering it manually"}
	}
	now, err := s.currentEpoch(r.Context())
	if err != nil {
		return nil, err
	}

	var run aiScheduleRunRow
	err = s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var sc aiScheduleRow
		err := tx.Model(&models.AISummarySchedule{}).
			Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("id = ? AND owner_user_id = ? AND enabled = 1", id, r.owner).
			Select(aiScheduleColumns).
			Take(&sc).Error
		if isNotFound(err) {
			return apiError{409, "AI_SUMMARY_SCHEDULE_DISABLED", "Enable the summary schedule before triggering it manually"}
		}
		if err != nil {
			return err
		}
		loc, err := (workerconfig.Application{Config: workerconfig.Config{Timezone: sc.TimeZone}}).Location()
		if err != nil {
			loc = time.UTC
		}
		localDate, _ := localScheduleClock(now, loc)
		summaryDate, err := addCalendarDays(localDate, -1)
		if err != nil {
			return err
		}

		runID := uuid.NewString()
		inserted := false
		rec := models.AISummaryScheduleRun{
			ID:            runID,
			ScheduleID:    sc.ID,
			RunDate:       localDate,
			SummaryDate:   summaryDate,
			Status:        "pending",
			Attempts:      0,
			NextAttemptAt: now,
			CreatedAt:     now,
			UpdatedAt:     now,
		}
		res := tx.Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "schedule_id"}, {Name: "run_date"}}, DoNothing: true}).
			Select("ID", "ScheduleID", "RunDate", "SummaryDate", "Status", "Attempts", "NextAttemptAt", "CreatedAt", "UpdatedAt").
			Create(&rec)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected > 0 {
			inserted = true
			run = aiScheduleRunRow{
				ID:          runID,
				ScheduleID:  sc.ID,
				RunDate:     localDate,
				SummaryDate: summaryDate,
				Status:      "pending",
			}
		} else {
			if err := tx.Model(&models.AISummaryScheduleRun{}).
				Where("schedule_id = ? AND run_date = ?", sc.ID, localDate).
				Select("id, schedule_id, run_date, summary_date, status, job_id, attempts, error").
				Take(&run).Error; err != nil {
				return err
			}
		}

		if !inserted && run.Status == "submitted" {
			jobFailed := !run.JobID.Valid || run.JobID.String == ""
			if !jobFailed {
				var jStatus string
				if jerr := tx.Model(&models.AIAnalysisJob{}).Where("id = ?", run.JobID.String).Select("status").Take(&jStatus).Error; isNotFound(jerr) || jStatus == "failed" {
					jobFailed = true
				}
			}
			if jobFailed {
				oldJobID := run.JobID
				if uerr := tx.Model(&models.AISummaryScheduleRun{}).
					Where("id = ? AND status = 'submitted'", run.ID).
					Updates(map[string]any{
						"status":          "pending",
						"job_id":          nil,
						"next_attempt_at": now,
						"error":           nil,
						"updated_at":      now,
					}).Error; uerr == nil {
					run.Status = "pending"
					run.JobID = sql.NullString{}
					run.Error = sql.NullString{}
					if oldJobID.Valid && oldJobID.String != "" {
						_ = tx.Model(&models.AIAnalysisJob{}).
							Where("id = ? AND owner_user_id = ? AND kind = 'summary' AND status = 'failed' AND schedule_run_id = ?", oldJobID.String, r.owner, run.ID).
							Updates(map[string]any{"schedule_run_id": nil, "updated_at": now}).Error
					}
				}
			}
		}
		if sc.NextRunDate == localDate {
			if nextDay, derr := addCalendarDays(localDate, 1); derr == nil {
				_ = tx.Model(&models.AISummarySchedule{}).Where("id = ?", sc.ID).Updates(map[string]any{"next_run_date": nextDay, "updated_at": now}).Error
			}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}

	if s.aiScheduler != nil {
		s.aiScheduler.tick(r.Context(), &now)
	}
	var current aiScheduleRunRow
	if err := s.gdb(r.Context()).Table("ai_summary_schedule_runs AS r").
		Joins("JOIN ai_summary_schedules AS s ON s.id = r.schedule_id").
		Where("r.id = ? AND s.owner_user_id = ?", run.ID, r.owner).
		Select("r.id, r.schedule_id, r.run_date, r.summary_date, r.status, r.job_id, r.attempts, r.error").
		Take(&current).Error; err == nil {
		run = current
	}
	out, err := s.publicAIScheduleRun(r.Context(), r.owner, run)
	if err != nil {
		return nil, err
	}
	r.status = 202
	return out, nil
}

func (s *Server) listAIScheduleRuns(r *request) (any, error) {
	id := r.PathValue("id")
	db := s.gdb(r.Context())
	var count int64
	if err := db.Model(&models.AISummarySchedule{}).Where("id = ? AND owner_user_id = ?", id, r.owner).Limit(1).Count(&count).Error; err != nil {
		return nil, err
	}
	if count == 0 {
		return nil, apiError{404, "AI_SUMMARY_SCHEDULE_NOT_FOUND", "The summary schedule was not found"}
	}
	limit := r.num("limit", 10)
	if limit < 1 {
		limit = 1
	} else if limit > 100 {
		limit = 100
	}
	var runs []aiScheduleRunRow
	if err := db.Table("ai_summary_schedule_runs AS r").
		Joins("JOIN ai_summary_schedules AS s ON s.id = r.schedule_id").
		Where("r.schedule_id = ? AND s.owner_user_id = ?", id, r.owner).
		Select("r.id, r.schedule_id, r.run_date, r.summary_date, r.status, r.job_id, r.attempts, r.error").
		Order("r.run_date DESC, r.created_at DESC, r.id DESC").
		Limit(limit).
		Scan(&runs).Error; err != nil {
		return nil, err
	}
	jobIDs := make([]string, 0, len(runs))
	seenJobIDs := make(map[string]struct{}, len(runs))
	for _, run := range runs {
		if run.JobID.Valid && run.JobID.String != "" {
			if _, ok := seenJobIDs[run.JobID.String]; !ok {
				seenJobIDs[run.JobID.String] = struct{}{}
				jobIDs = append(jobIDs, run.JobID.String)
			}
		}
	}
	jobsByID, err := s.getAIJobsForOwner(r.Context(), jobIDs, r.owner)
	if err != nil {
		return nil, err
	}
	out := make([]object, 0, len(runs))
	for _, run := range runs {
		var job *aiJobRow
		if run.JobID.Valid && run.JobID.String != "" {
			if j, ok := jobsByID[run.JobID.String]; ok {
				job = &j
			}
		}
		out = append(out, formatAIScheduleRun(run, job))
	}
	return object{"runs": out}, nil
}

func (s *Server) createUnreadSummary(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	groupID := r.PathValue("groupId")
	headLimit := (historicalSummaryMessageLimit + 1) / 2
	tailLimit := historicalSummaryMessageLimit / 2

	db := s.gdb(r.Context())
	type unreadRow struct {
		MessageID   string `gorm:"column:message_id"`
		MessageTime *int64 `gorm:"column:message_time"`
	}
	var ids []string
	var total int
	var earliest, latest sql.NullInt64
	var groupMissing bool
	err := db.Transaction(func(tx *gorm.DB) error {
		var meta struct {
			ReadMessageID   *string `gorm:"column:read_message_id"`
			ReadMessageTime *int64  `gorm:"column:read_message_time"`
		}
		err := tx.Table("groups AS g").
			Joins("JOIN accounts AS a ON a.account_id = g.account_id").
			Joins("LEFT JOIN group_read_positions AS rp ON rp.account_id = g.account_id AND rp.group_id = g.group_id AND rp.owner_user_id = a.owner_user_id").
			Where("a.owner_user_id = ? AND g.account_id = ? AND g.group_id = ?", r.owner, accountID, groupID).
			Select("rp.message_id AS read_message_id, rp.message_time AS read_message_time").
			Take(&meta).Error
		if isNotFound(err) {
			groupMissing = true
			return nil
		}
		if err != nil {
			return err
		}
		filterCfg := s.loadMessageFilterConfig(r.Context(), r.owner)
		baseUnread := func() *gorm.DB {
			q := tx.Session(&gorm.Session{NewDB: true}).Model(&models.Message{}).
				Where("account_id = ? AND group_id = ? AND is_deleted = 0", accountID, groupID)
			q = applyMessageFilterToGorm(q, filterCfg, "messages")
			if meta.ReadMessageID != nil {
				rpTime := int64(0)
				if meta.ReadMessageTime != nil {
					rpTime = *meta.ReadMessageTime
				}
				rpID := *meta.ReadMessageID
				idExpr := models.MessageIDOrderFor("message_id")
				q = q.Where("COALESCE(message_time, 0) >= ? AND (COALESCE(message_time, 0), "+idExpr+", message_id) > (?, ?, ?)",
					rpTime, rpTime, models.MessageIDOrderKey(rpID), rpID)
			}
			return q
		}
		ascOrder := "COALESCE(message_time, 0) ASC, " + models.MessageIDOrderFor("message_id") + " ASC, message_id ASC"
		descOrder := "COALESCE(message_time, 0) DESC, " + models.MessageIDOrderFor("message_id") + " DESC, message_id DESC"

		var head []unreadRow
		if err := baseUnread().Select("message_id, message_time").Order(ascOrder).Limit(historicalSummaryMessageLimit + 1).Find(&head).Error; err != nil {
			return err
		}
		recordSampleTime := func(mt *int64) {
			if mt == nil {
				return
			}
			if !earliest.Valid || *mt < earliest.Int64 {
				earliest = sql.NullInt64{Int64: *mt, Valid: true}
			}
			if !latest.Valid || *mt > latest.Int64 {
				latest = sql.NullInt64{Int64: *mt, Valid: true}
			}
		}
		if len(head) <= historicalSummaryMessageLimit {
			total = len(head)
			ids = make([]string, len(head))
			for i, row := range head {
				ids[i] = row.MessageID
				recordSampleTime(row.MessageTime)
			}
			return nil
		}
		var totalCount int64
		if err := baseUnread().Count(&totalCount).Error; err != nil {
			return err
		}
		total = int(totalCount)
		head = head[:headLimit]
		var tail []unreadRow
		if tailLimit > 0 {
			if err := baseUnread().Select("message_id, message_time").Order(descOrder).Limit(tailLimit).Find(&tail).Error; err != nil {
				return err
			}
			slices.Reverse(tail)
		}
		ids = make([]string, 0, len(head)+len(tail))
		for _, row := range head {
			ids = append(ids, row.MessageID)
			recordSampleTime(row.MessageTime)
		}
		for _, row := range tail {
			ids = append(ids, row.MessageID)
			recordSampleTime(row.MessageTime)
		}
		return nil
	}, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
	if err != nil {
		return nil, err
	}
	if groupMissing {
		return nil, apiError{404, "GROUP_NOT_FOUND", "Group not found"}
	}
	if total == 0 {
		return nil, apiError{409, "NO_UNREAD_MESSAGES", "This group has no unread messages"}
	}

	llmCfg, err := s.resolveEffectiveLLM(r.Context())
	if err != nil {
		return nil, err
	}
	if !llmCfg.Enabled {
		return nil, apiError{503, "LLM_DISABLED", "LLM analysis is not enabled"}
	}
	if !llmCfg.Configured {
		return nil, apiError{503, "LLM_PROVIDER_NOT_CONFIGURED", "The selected LLM provider has no API key configured"}
	}

	var activeCount int64
	if err := db.Model(&models.AIAnalysisJob{}).Where("owner_user_id = ? AND status IN ('queued','running')", r.owner).Count(&activeCount).Error; err != nil {
		return nil, err
	}
	if int(activeCount) >= s.cfg.LLM.MaxQueuedJobsPerUser {
		return nil, apiError{429, "AI_QUEUE_LIMITED", "Too many queued AI analysis jobs; try again later"}
	}
	if s.limiter != nil {
		wait, lerr := s.limiter.consume(r.Context(), "ai-analysis:"+r.owner, s.cfg.LLM.RequestsPerWindow, s.cfg.LLM.RateLimitWindowSeconds)
		if lerr == nil && wait > 0 {
			return nil, apiError{429, "AI_RATE_LIMITED", "Too many AI analysis requests; try again later"}
		}
	}

	firstEpoch := time.Now().Unix()
	if earliest.Valid {
		firstEpoch = earliest.Int64
	} else if latest.Valid {
		firstEpoch = latest.Int64
	}
	lastEpoch := firstEpoch
	if latest.Valid {
		lastEpoch = latest.Int64
	}
	fromDate, _ := localScheduleClock(firstEpoch, s.location)
	toDate, _ := localScheduleClock(lastEpoch, s.location)

	snapshotJSON, err := json.Marshal(struct {
		IDs   []string `json:"ids"`
		Total int      `json:"total"`
	}{IDs: ids, Total: total})
	if err != nil {
		return nil, err
	}
	sampled := len(ids)
	truncInt := 0
	if total > sampled {
		truncInt = 1
	}

	var jobRes aiJobRow
	var reused bool
	err = s.txGorm(r.Context(), func(tx *gorm.DB) error {
		if err := advisoryXactLock(tx, fmt.Sprintf("weibogroup:ai-analysis:%s", r.owner)); err != nil {
			return err
		}
		err := tx.Model(&models.AIAnalysisJob{}).
			Where(`owner_user_id = ? AND account_id = ? AND group_id = ? AND from_date = ? AND to_date = ? AND kind = 'summary'
				AND question IS NULL AND unread_snapshot = ?::jsonb AND summary_prompt IS NULL
				AND prompt_template_id = 'conversation.summary.v1' AND prompt_template_version = 1
				AND prompt_profile_id IS NULL AND prompt_profile_version IS NULL
				AND time_zone = ? AND allow_send = 0 AND schedule_run_id IS NULL AND status IN ('queued','running')`,
				r.owner, accountID, groupID, fromDate, toDate, string(snapshotJSON), s.cfg.Timezone).
			Select(aiJobSelectColumns).
			Order("created_at DESC, id DESC").
			Take(&jobRes).Error
		if err == nil {
			reused = true
			return nil
		}
		if !isNotFound(err) {
			return err
		}

		var txActive int64
		if err := tx.Model(&models.AIAnalysisJob{}).Where("owner_user_id = ? AND status IN ('queued','running')", r.owner).Count(&txActive).Error; err != nil {
			return err
		}
		if int(txActive) >= s.cfg.LLM.MaxQueuedJobsPerUser {
			return apiError{429, "AI_QUEUE_LIMITED", "Too many queued AI analysis jobs; try again later"}
		}

		jobID := uuid.NewString()
		now := time.Now().Unix()
		tz := s.cfg.Timezone
		rec := models.AIAnalysisJob{
			ID:                    jobID,
			OwnerUserID:           r.owner,
			AccountID:             accountID,
			GroupID:               groupID,
			FromDate:              fromDate,
			ToDate:                toDate,
			Kind:                  "summary",
			UnreadSnapshot:        snapshotJSON,
			PromptTemplateID:      "conversation.summary.v1",
			PromptTemplateVersion: 1,
			TimeZone:              &tz,
			AllowSend:             0,
			Status:                "queued",
			RunAttempts:           0,
			MessageCount:          total,
			SampledMessageCount:   sampled,
			ProcessedChunks:       0,
			TotalChunks:           0,
			UsedMessageCount:      0,
			Truncated:             truncInt,
			CreatedAt:             now,
			UpdatedAt:             now,
		}
		if err := tx.Select(
			"ID", "OwnerUserID", "AccountID", "GroupID", "FromDate", "ToDate", "Kind",
			"Question", "SummaryPrompt", "UnreadSnapshot", "PromptTemplateID", "PromptTemplateVersion",
			"PromptProfileID", "PromptProfileVersion", "PromptProfileName", "TimeZone",
			"AllowSend", "Status", "ClaimToken", "RunAttempts", "WriteStartedAt", "ScheduleRunID",
			"MessageCount", "SampledMessageCount", "ProcessedChunks", "TotalChunks",
			"UsedMessageCount", "Truncated", "ErrorCode", "CreatedAt", "UpdatedAt",
		).Create(&rec).Error; err != nil {
			return err
		}
		return tx.Model(&models.AIAnalysisJob{}).Where("id = ?", jobID).Select(aiJobSelectColumns).Take(&jobRes).Error
	})
	if err != nil {
		return nil, err
	}
	r.status = 202
	return publicAIAnalysisJob(jobRes, &reused), nil
}

func extractCitations(content, publicBaseURL, accountID, groupID string) []object {
	matches := aiCitationPattern.FindAllStringSubmatch(content, -1)
	if len(matches) == 0 {
		return nil
	}
	base, err := url.Parse(publicBaseURL)
	if err != nil {
		return nil
	}
	seen := map[string]bool{}
	var out []object
	for _, m := range matches {
		if len(m) < 2 {
			continue
		}
		for _, id := range aiCitationIDPattern.FindAllString(m[1], -1) {
			if seen[id] {
				continue
			}
			seen[id] = true
			u := *base
			q := u.Query()
			q.Set("accountId", accountID)
			q.Set("groupId", groupID)
			q.Set("messageId", id)
			u.RawQuery = q.Encode()
			out = append(out, object{
				"messageId": id,
				"url":       u.String(),
			})
		}
	}
	return out
}

func (s *Server) getUnreadSummary(r *request) (any, error) {
	id := r.PathValue("id")
	var j aiJobRow
	err := s.gdb(r.Context()).Model(&models.AIAnalysisJob{}).
		Where("id = ? AND owner_user_id = ? AND unread_snapshot IS NOT NULL", id, r.owner).
		Select(aiJobSelectColumns).
		Take(&j).Error
	if isNotFound(err) {
		return nil, apiError{404, "AI_ANALYSIS_JOB_NOT_FOUND", "Unread summary not found"}
	}
	if err != nil {
		return nil, err
	}
	out := publicAIAnalysisJob(j, nil)
	if j.Status == "succeeded" && j.Content.Valid && j.Content.String != "" {
		if citations := extractCitations(j.Content.String, s.cfg.PublicBaseURL, j.AccountID, j.GroupID); len(citations) > 0 {
			out["citations"] = citations
		}
	}
	return out, nil
}

type aiHistoryBaseRow struct {
	ID                  string         `gorm:"column:id"`
	AccountID           string         `gorm:"column:account_id"`
	GroupID             string         `gorm:"column:group_id"`
	GroupName           sql.NullString `gorm:"column:group_name"`
	FromDate            string         `gorm:"column:from_date"`
	ToDate              string         `gorm:"column:to_date"`
	Kind                string         `gorm:"column:kind"`
	Question            sql.NullString `gorm:"column:question"`
	SummaryPrompt       sql.NullString `gorm:"column:summary_prompt"`
	Status              string         `gorm:"column:status"`
	MessageCount        int64          `gorm:"column:message_count"`
	SampledMessageCount int64          `gorm:"column:sampled_message_count"`
	UsedMessageCount    int64          `gorm:"column:used_message_count"`
	Truncated           bool           `gorm:"column:truncated"`
	ProfileID           sql.NullString `gorm:"column:profile_id"`
	Model               sql.NullString `gorm:"column:model"`
	ReasoningEffort     sql.NullString `gorm:"column:reasoning_effort"`
	ThinkingDurationMS  sql.NullInt64  `gorm:"column:thinking_duration_ms"`
	ErrorCode           sql.NullString `gorm:"column:error_code"`
	Error               sql.NullString `gorm:"column:error"`
	IsUnread            bool           `gorm:"column:is_unread"`
	IsScheduled         bool           `gorm:"column:is_scheduled"`
	CreatedAt           int64          `gorm:"column:created_at"`
	StartedAt           sql.NullInt64  `gorm:"column:started_at"`
	FinishedAt          sql.NullInt64  `gorm:"column:finished_at"`
}

type aiHistoryListRow struct {
	ID                  string         `gorm:"column:id"`
	AccountID           string         `gorm:"column:account_id"`
	GroupID             string         `gorm:"column:group_id"`
	GroupName           sql.NullString `gorm:"column:group_name"`
	FromDate            string         `gorm:"column:from_date"`
	ToDate              string         `gorm:"column:to_date"`
	Kind                string         `gorm:"column:kind"`
	Question            sql.NullString `gorm:"column:question"`
	SummaryPrompt       sql.NullString `gorm:"column:summary_prompt"`
	Status              string         `gorm:"column:status"`
	MessageCount        int64          `gorm:"column:message_count"`
	SampledMessageCount int64          `gorm:"column:sampled_message_count"`
	UsedMessageCount    int64          `gorm:"column:used_message_count"`
	Truncated           bool           `gorm:"column:truncated"`
	ProfileID           sql.NullString `gorm:"column:profile_id"`
	Model               sql.NullString `gorm:"column:model"`
	ReasoningEffort     sql.NullString `gorm:"column:reasoning_effort"`
	ThinkingDurationMS  sql.NullInt64  `gorm:"column:thinking_duration_ms"`
	ErrorCode           sql.NullString `gorm:"column:error_code"`
	Error               sql.NullString `gorm:"column:error"`
	IsUnread            bool           `gorm:"column:is_unread"`
	IsScheduled         bool           `gorm:"column:is_scheduled"`
	CreatedAt           int64          `gorm:"column:created_at"`
	StartedAt           sql.NullInt64  `gorm:"column:started_at"`
	FinishedAt          sql.NullInt64  `gorm:"column:finished_at"`
	HasReasoning        bool           `gorm:"column:has_reasoning"`
	ReasoningChars      int64          `gorm:"column:reasoning_chars"`
	ContentHead         string         `gorm:"column:content_head"`
}

type aiHistoryDetailRow struct {
	ID                  string         `gorm:"column:id"`
	AccountID           string         `gorm:"column:account_id"`
	GroupID             string         `gorm:"column:group_id"`
	GroupName           sql.NullString `gorm:"column:group_name"`
	FromDate            string         `gorm:"column:from_date"`
	ToDate              string         `gorm:"column:to_date"`
	Kind                string         `gorm:"column:kind"`
	Question            sql.NullString `gorm:"column:question"`
	SummaryPrompt       sql.NullString `gorm:"column:summary_prompt"`
	Status              string         `gorm:"column:status"`
	MessageCount        int64          `gorm:"column:message_count"`
	SampledMessageCount int64          `gorm:"column:sampled_message_count"`
	UsedMessageCount    int64          `gorm:"column:used_message_count"`
	Truncated           bool           `gorm:"column:truncated"`
	ProfileID           sql.NullString `gorm:"column:profile_id"`
	Model               sql.NullString `gorm:"column:model"`
	ReasoningEffort     sql.NullString `gorm:"column:reasoning_effort"`
	ThinkingDurationMS  sql.NullInt64  `gorm:"column:thinking_duration_ms"`
	ErrorCode           sql.NullString `gorm:"column:error_code"`
	Error               sql.NullString `gorm:"column:error"`
	IsUnread            bool           `gorm:"column:is_unread"`
	IsScheduled         bool           `gorm:"column:is_scheduled"`
	CreatedAt           int64          `gorm:"column:created_at"`
	StartedAt           sql.NullInt64  `gorm:"column:started_at"`
	FinishedAt          sql.NullInt64  `gorm:"column:finished_at"`
	ReasoningContent    sql.NullString `gorm:"column:reasoning_content"`
	ParamsJSON          []byte         `gorm:"column:params_json"`
	Content             sql.NullString `gorm:"column:content"`
}

func (r aiHistoryListRow) base() aiHistoryBaseRow {
	return aiHistoryBaseRow{
		ID: r.ID, AccountID: r.AccountID, GroupID: r.GroupID, GroupName: r.GroupName,
		FromDate: r.FromDate, ToDate: r.ToDate, Kind: r.Kind, Question: r.Question,
		SummaryPrompt: r.SummaryPrompt, Status: r.Status, MessageCount: r.MessageCount,
		SampledMessageCount: r.SampledMessageCount, UsedMessageCount: r.UsedMessageCount,
		Truncated: r.Truncated, ProfileID: r.ProfileID, Model: r.Model,
		ReasoningEffort: r.ReasoningEffort, ThinkingDurationMS: r.ThinkingDurationMS,
		ErrorCode: r.ErrorCode, Error: r.Error, IsUnread: r.IsUnread, IsScheduled: r.IsScheduled,
		CreatedAt: r.CreatedAt, StartedAt: r.StartedAt, FinishedAt: r.FinishedAt,
	}
}

func (r aiHistoryDetailRow) base() aiHistoryBaseRow {
	return aiHistoryBaseRow{
		ID: r.ID, AccountID: r.AccountID, GroupID: r.GroupID, GroupName: r.GroupName,
		FromDate: r.FromDate, ToDate: r.ToDate, Kind: r.Kind, Question: r.Question,
		SummaryPrompt: r.SummaryPrompt, Status: r.Status, MessageCount: r.MessageCount,
		SampledMessageCount: r.SampledMessageCount, UsedMessageCount: r.UsedMessageCount,
		Truncated: r.Truncated, ProfileID: r.ProfileID, Model: r.Model,
		ReasoningEffort: r.ReasoningEffort, ThinkingDurationMS: r.ThinkingDurationMS,
		ErrorCode: r.ErrorCode, Error: r.Error, IsUnread: r.IsUnread, IsScheduled: r.IsScheduled,
		CreatedAt: r.CreatedAt, StartedAt: r.StartedAt, FinishedAt: r.FinishedAt,
	}
}

const aiHistoryBaseSelectColumns = `j.id, j.account_id, j.group_id, g.name AS group_name, j.from_date, j.to_date, j.kind,
	j.question, j.summary_prompt, j.status,
	j.message_count, j.sampled_message_count, j.used_message_count,
	j.truncated = 1 AS truncated,
	j.profile_id, j.model, j.reasoning_effort, j.thinking_duration_ms,
	j.error_code, j.error,
	j.unread_snapshot IS NOT NULL AS is_unread,
	j.schedule_run_id IS NOT NULL AS is_scheduled,
	j.created_at, j.started_at, j.finished_at`

func buildAIContentPreview(raw string, maxRunes int) string {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" || maxRunes <= 0 {
		return ""
	}
	if utf8.RuneCountInString(trimmed) <= maxRunes {
		return trimmed
	}
	count := 0
	for i := range trimmed {
		if count == maxRunes {
			return strings.TrimSpace(trimmed[:i])
		}
		count++
	}
	return trimmed
}

func formatAIHistoryBase(row aiHistoryBaseRow) object {
	return object{
		"id":                  row.ID,
		"accountId":           row.AccountID,
		"groupId":             row.GroupID,
		"groupName":           formatNullableText(row.GroupName),
		"fromDate":            row.FromDate,
		"toDate":              row.ToDate,
		"kind":                row.Kind,
		"question":            formatNullableText(row.Question),
		"summaryPrompt":       formatNullableText(row.SummaryPrompt),
		"status":              row.Status,
		"messageCount":        row.MessageCount,
		"sampledMessageCount": row.SampledMessageCount,
		"usedMessageCount":    row.UsedMessageCount,
		"truncated":           row.Truncated,
		"profileId":           formatNullableText(row.ProfileID),
		"model":               formatNullableText(row.Model),
		"reasoningEffort":     formatNullableText(row.ReasoningEffort),
		"thinkingDurationMs":  formatNullableInt(row.ThinkingDurationMS),
		"errorCode":           formatNullableText(row.ErrorCode),
		"error":               formatNullableText(row.Error),
		"isUnread":            row.IsUnread,
		"isScheduled":         row.IsScheduled,
		"createdAt":           row.CreatedAt,
		"startedAt":           formatNullableInt(row.StartedAt),
		"finishedAt":          formatNullableInt(row.FinishedAt),
	}
}

func publicAIHistoryItem(row aiHistoryListRow) object {
	out := formatAIHistoryBase(row.base())
	out["hasReasoning"] = row.HasReasoning
	reasoningChars := row.ReasoningChars
	if reasoningChars < 0 {
		reasoningChars = 0
	}
	out["reasoningChars"] = reasoningChars
	out["contentPreview"] = buildAIContentPreview(row.ContentHead, 240)
	return out
}

func publicAIHistoryDetail(row aiHistoryDetailRow) object {
	out := formatAIHistoryBase(row.base())
	out["reasoningContent"] = formatNullableText(row.ReasoningContent)
	out["params"] = formatNullableJobParams(row.ParamsJSON)
	out["content"] = formatNullableText(row.Content)
	return out
}

func (s *Server) listAIHistory(r *request) (any, error) {
	accountID := jsvalue.Trim(r.q.Get("accountId"))
	groupID := jsvalue.Trim(r.q.Get("groupId"))
	kind := jsvalue.Trim(r.q.Get("kind"))
	if kind != "" && kind != "summary" && kind != "ask" {
		return nil, invalid("querystring/kind must be equal to one of the allowed values")
	}
	status := jsvalue.Trim(r.q.Get("status"))
	if status != "" && status != "queued" && status != "running" && status != "succeeded" && status != "failed" {
		return nil, invalid("querystring/status must be equal to one of the allowed values")
	}
	keyword := jsvalue.Trim(r.q.Get("q"))
	if utf8.RuneCountInString(keyword) > 200 {
		return nil, invalid("querystring/q must NOT have more than 200 characters")
	}
	limit := r.num("limit", 20)
	if limit < 1 || limit > 100 {
		return nil, invalid("querystring/limit must be between 1 and 100")
	}
	offset := r.num("offset", 0)
	if offset < 0 || offset > 100000 {
		return nil, invalid("querystring/offset must be between 0 and 100000")
	}

	base := s.gdb(r.Context()).Table("ai_analysis_jobs AS j").
		Joins("JOIN accounts AS a ON a.account_id = j.account_id AND a.owner_user_id = ?", r.owner).
		Joins("LEFT JOIN groups AS g ON g.account_id = j.account_id AND g.group_id = j.group_id").
		Where("j.owner_user_id = ?", r.owner)
	if accountID != "" {
		base = base.Where("j.account_id = ?", accountID)
	}
	if groupID != "" {
		base = base.Where("j.group_id = ?", groupID)
	}
	if kind != "" {
		base = base.Where("j.kind = ?", kind)
	}
	if status != "" {
		base = base.Where("j.status = ?", status)
	}
	if keyword != "" {
		pat := "%" + escapeLikePattern(keyword) + "%"
		base = base.Where(
			"(COALESCE(j.question, '') ILIKE ? ESCAPE '\\' OR COALESCE(j.summary_prompt, '') ILIKE ? ESCAPE '\\' OR COALESCE(j.content, '') ILIKE ? ESCAPE '\\' OR COALESCE(g.name, '') ILIKE ? ESCAPE '\\')",
			pat, pat, pat, pat,
		)
	}

	var total int64
	if err := base.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		return nil, err
	}

	var rows []aiHistoryListRow
	if err := base.Session(&gorm.Session{}).
		Select(aiHistoryBaseSelectColumns + `,
			(j.reasoning_content IS NOT NULL AND btrim(j.reasoning_content) <> '') AS has_reasoning,
			CASE WHEN j.reasoning_content IS NOT NULL AND btrim(j.reasoning_content) <> '' THEN char_length(j.reasoning_content) ELSE 0 END AS reasoning_chars,
			COALESCE(left(j.content, 1024), '') AS content_head`).
		Order("j.created_at DESC, j.id DESC").
		Limit(limit).
		Offset(offset).
		Scan(&rows).Error; err != nil {
		return nil, err
	}

	items := make([]object, 0, len(rows))
	for _, row := range rows {
		items = append(items, publicAIHistoryItem(row))
	}
	return object{
		"items": items,
		"total": int(total),
	}, nil
}

func (s *Server) getAIHistory(r *request) (any, error) {
	id := r.PathValue("id")
	if !aiHistoryIDPattern.MatchString(id) {
		return nil, invalid(`params/id must match pattern "^[0-9a-fA-F-]{36}$"`)
	}
	var row aiHistoryDetailRow
	err := s.gdb(r.Context()).Table("ai_analysis_jobs AS j").
		Joins("JOIN accounts AS a ON a.account_id = j.account_id AND a.owner_user_id = ?", r.owner).
		Joins("LEFT JOIN groups AS g ON g.account_id = j.account_id AND g.group_id = j.group_id").
		Where("j.id = ? AND j.owner_user_id = ?", id, r.owner).
		Select(aiHistoryBaseSelectColumns + `, j.reasoning_content, j.params_json, j.content`).
		Take(&row).Error
	if isNotFound(err) {
		return nil, apiError{404, "AI_ANALYSIS_JOB_NOT_FOUND", "The analysis job was not found"}
	}
	if err != nil {
		return nil, err
	}
	return publicAIHistoryDetail(row), nil
}

func (s *Server) deleteAIHistory(r *request) (any, error) {
	id := r.PathValue("id")
	if !aiHistoryIDPattern.MatchString(id) {
		return nil, invalid(`params/id must match pattern "^[0-9a-fA-F-]{36}$"`)
	}
	err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var jobStatus string
		err := tx.Table("ai_analysis_jobs AS j").
			Joins("JOIN accounts AS a ON a.account_id = j.account_id AND a.owner_user_id = ?", r.owner).
			Where("j.id = ? AND j.owner_user_id = ?", id, r.owner).
			Clauses(clause.Locking{Strength: "UPDATE", Table: clause.Table{Name: "j"}}).
			Select("j.status").
			Take(&jobStatus).Error
		if isNotFound(err) {
			return apiError{404, "AI_ANALYSIS_JOB_NOT_FOUND", "The analysis job was not found"}
		}
		if err != nil {
			return err
		}
		if jobStatus == "queued" || jobStatus == "running" {
			return apiError{409, "AI_JOB_ACTIVE", "Cannot delete an active or queued AI analysis job"}
		}
		res := tx.Where("id = ? AND owner_user_id = ? AND status NOT IN ('queued', 'running')", id, r.owner).Delete(&models.AIAnalysisJob{})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			return apiError{404, "AI_ANALYSIS_JOB_NOT_FOUND", "The analysis job was not found"}
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	r.status = 204
	return nil, nil
}
