package viewer

import (
	"regexp"
	"slices"
	"strings"
	"unicode/utf8"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
)

var aiHistoryIDPattern = regexp.MustCompile(`^[0-9a-fA-F-]{36}$`)

type aiGroupKey struct {
	accountID string
	groupID   string
}

func validateAIHistoryID(id string) error {
	if !aiHistoryIDPattern.MatchString(id) {
		return invalid(`params/id must match pattern "^[0-9a-fA-F-]{36}$"`)
	}
	return nil
}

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

func formatAIHistoryBase(job models.AIAnalysisJob, groupName *string) object {
	return object{
		"id":                  job.ID,
		"accountId":           job.AccountID,
		"groupId":             job.GroupID,
		"groupName":           formatNullableStrPtr(groupName),
		"fromDate":            job.FromDate,
		"toDate":              job.ToDate,
		"kind":                job.Kind,
		"question":            formatNullableStrPtr(job.Question),
		"summaryPrompt":       formatNullableStrPtr(job.SummaryPrompt),
		"status":              job.Status,
		"messageCount":        int64(job.MessageCount),
		"sampledMessageCount": int64(job.SampledMessageCount),
		"usedMessageCount":    int64(job.UsedMessageCount),
		"truncated":           job.Truncated == 1,
		"profileId":           formatNullableStrPtr(job.ProfileID),
		"model":               formatNullableStrPtr(job.Model),
		"reasoningEffort":     formatNullableStrPtr(job.ReasoningEffort),
		"thinkingDurationMs":  formatNullableInt64Ptr(job.ThinkingDurationMS),
		"errorCode":           formatNullableStrPtr(job.ErrorCode),
		"error":               formatNullableStrPtr(job.Error),
		"isUnread":            hasNonNullJSON(job.UnreadSnapshot),
		"isScheduled":         job.ScheduleRunID != nil,
		"createdAt":           job.CreatedAt,
		"startedAt":           formatNullableInt64Ptr(job.StartedAt),
		"finishedAt":          formatNullableInt64Ptr(job.FinishedAt),
	}
}

func publicAIHistoryItem(job models.AIAnalysisJob, groupName *string) object {
	out := formatAIHistoryBase(job, groupName)
	hasReasoning := job.ReasoningContent != nil && strings.TrimSpace(*job.ReasoningContent) != ""
	var reasoningChars int64
	if hasReasoning {
		reasoningChars = int64(utf8.RuneCountInString(*job.ReasoningContent))
	}
	contentPreview := ""
	if job.Content != nil {
		contentPreview = buildAIContentPreview(*job.Content, 240)
	}
	out["hasReasoning"] = hasReasoning
	out["reasoningChars"] = reasoningChars
	out["contentPreview"] = contentPreview
	return out
}

func publicAIHistoryDetail(job models.AIAnalysisJob, groupName *string) object {
	out := formatAIHistoryBase(job, groupName)
	out["reasoningContent"] = formatNullableStrPtr(job.ReasoningContent)
	out["params"] = formatNullableJobParams(job.ParamsJSON)
	out["content"] = formatNullableStrPtr(job.Content)
	return out
}

func loadGroupNamesForJobs(db *gorm.DB, jobs []models.AIAnalysisJob) (map[aiGroupKey]string, error) {
	names := make(map[aiGroupKey]string, len(jobs))
	if len(jobs) == 0 {
		return names, nil
	}
	accSet := make(map[string]struct{}, len(jobs))
	grpSet := make(map[string]struct{}, len(jobs))
	accIDs := make([]string, 0, len(jobs))
	grpIDs := make([]string, 0, len(jobs))
	for _, j := range jobs {
		if _, ok := accSet[j.AccountID]; !ok {
			accSet[j.AccountID] = struct{}{}
			accIDs = append(accIDs, j.AccountID)
		}
		if _, ok := grpSet[j.GroupID]; !ok {
			grpSet[j.GroupID] = struct{}{}
			grpIDs = append(grpIDs, j.GroupID)
		}
	}
	var groupRows []models.Group
	if err := db.Model(&models.Group{}).
		Select("account_id", "group_id", "name").
		Clauses(
			clause.IN{Column: clause.Column{Name: "account_id"}, Values: stringSliceToAny(accIDs)},
			clause.IN{Column: clause.Column{Name: "group_id"}, Values: stringSliceToAny(grpIDs)},
		).
		Find(&groupRows).Error; err != nil {
		return nil, err
	}
	for _, g := range groupRows {
		names[aiGroupKey{accountID: g.AccountID, groupID: g.GroupID}] = g.Name
	}
	return names, nil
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

	db := s.gdb(r.Context())
	var ownedAccountIDs []string
	if err := db.Model(&models.Account{}).
		Where(&models.Account{OwnerUserID: r.owner}).
		Pluck("account_id", &ownedAccountIDs).Error; err != nil {
		return nil, err
	}
	if len(ownedAccountIDs) == 0 {
		return object{"items": []object{}, "total": 0}, nil
	}
	targetAccountIDs := ownedAccountIDs
	if accountID != "" {
		if !slices.Contains(ownedAccountIDs, accountID) {
			return object{"items": []object{}, "total": 0}, nil
		}
		targetAccountIDs = []string{accountID}
	}

	var groupNames map[aiGroupKey]string
	var matchedGroups []aiGroupKey
	if keyword != "" {
		var groupRows []models.Group
		gq := db.Model(&models.Group{}).
			Select("account_id", "group_id", "name").
			Clauses(clause.IN{Column: clause.Column{Name: "account_id"}, Values: stringSliceToAny(targetAccountIDs)})
		if groupID != "" {
			gq = gq.Where(&models.Group{GroupID: groupID})
		}
		if err := gq.Find(&groupRows).Error; err != nil {
			return nil, err
		}
		groupNames = make(map[aiGroupKey]string, len(groupRows))
		lowerKW := strings.ToLower(keyword)
		for _, g := range groupRows {
			key := aiGroupKey{accountID: g.AccountID, groupID: g.GroupID}
			groupNames[key] = g.Name
			if strings.Contains(strings.ToLower(g.Name), lowerKW) {
				matchedGroups = append(matchedGroups, key)
			}
		}
	}

	base := db.Model(&models.AIAnalysisJob{}).
		Where(&models.AIAnalysisJob{
			OwnerUserID: r.owner,
			AccountID:   accountID,
			GroupID:     groupID,
			Kind:        kind,
			Status:      status,
		})
	if accountID == "" {
		base = base.Clauses(clause.IN{Column: clause.Column{Name: "account_id"}, Values: stringSliceToAny(targetAccountIDs)})
	}
	if keyword != "" {
		pat := "%" + escapeLikePattern(keyword) + "%"
		kw := db.Session(&gorm.Session{NewDB: true}).
			Where("question ILIKE ? ESCAPE '\\'", pat).
			Or("summary_prompt ILIKE ? ESCAPE '\\'", pat).
			Or("content ILIKE ? ESCAPE '\\'", pat)
		for _, gk := range matchedGroups {
			kw = kw.Or(&models.AIAnalysisJob{AccountID: gk.accountID, GroupID: gk.groupID})
		}
		base = base.Where(kw)
	}

	var total int64
	if err := base.Session(&gorm.Session{}).Count(&total).Error; err != nil {
		return nil, err
	}
	if total == 0 {
		return object{"items": []object{}, "total": 0}, nil
	}

	var rows []models.AIAnalysisJob
	if err := base.Session(&gorm.Session{}).
		Clauses(clause.OrderBy{Columns: []clause.OrderByColumn{
			{Column: clause.Column{Name: "created_at"}, Desc: true},
			{Column: clause.Column{Name: "id"}, Desc: true},
		}}).
		Limit(limit).
		Offset(offset).
		Find(&rows).Error; err != nil {
		return nil, err
	}

	if groupNames == nil {
		var err error
		groupNames, err = loadGroupNamesForJobs(db, rows)
		if err != nil {
			return nil, err
		}
	}

	items := make([]object, 0, len(rows))
	for _, row := range rows {
		var gn *string
		if name, ok := groupNames[aiGroupKey{accountID: row.AccountID, groupID: row.GroupID}]; ok {
			v := name
			gn = &v
		}
		items = append(items, publicAIHistoryItem(row, gn))
	}
	return object{
		"items": items,
		"total": int(total),
	}, nil
}

func (s *Server) getAIHistory(r *request) (any, error) {
	id := r.PathValue("id")
	if err := validateAIHistoryID(id); err != nil {
		return nil, err
	}
	db := s.gdb(r.Context())
	var job models.AIAnalysisJob
	err := db.Where(&models.AIAnalysisJob{ID: id, OwnerUserID: r.owner}).Take(&job).Error
	if isNotFound(err) {
		return nil, apiError{404, "AI_ANALYSIS_JOB_NOT_FOUND", "The analysis job was not found"}
	}
	if err != nil {
		return nil, err
	}
	var accCount int64
	if err := db.Model(&models.Account{}).
		Where(&models.Account{AccountID: job.AccountID, OwnerUserID: r.owner}).
		Limit(1).
		Count(&accCount).Error; err != nil {
		return nil, err
	}
	if accCount == 0 {
		return nil, apiError{404, "AI_ANALYSIS_JOB_NOT_FOUND", "The analysis job was not found"}
	}
	var groupName *string
	var grp models.Group
	if err := db.Select("name").Where(&models.Group{AccountID: job.AccountID, GroupID: job.GroupID}).Take(&grp).Error; err == nil {
		v := grp.Name
		groupName = &v
	} else if !isNotFound(err) {
		return nil, err
	}
	return publicAIHistoryDetail(job, groupName), nil
}

func (s *Server) deleteAIHistory(r *request) (any, error) {
	id := r.PathValue("id")
	if err := validateAIHistoryID(id); err != nil {
		return nil, err
	}
	err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var job models.AIAnalysisJob
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where(&models.AIAnalysisJob{ID: id, OwnerUserID: r.owner}).
			Take(&job).Error
		if isNotFound(err) {
			return apiError{404, "AI_ANALYSIS_JOB_NOT_FOUND", "The analysis job was not found"}
		}
		if err != nil {
			return err
		}
		var accCount int64
		if err := tx.Model(&models.Account{}).
			Where(&models.Account{AccountID: job.AccountID, OwnerUserID: r.owner}).
			Limit(1).
			Count(&accCount).Error; err != nil {
			return err
		}
		if accCount == 0 {
			return apiError{404, "AI_ANALYSIS_JOB_NOT_FOUND", "The analysis job was not found"}
		}
		if job.Status == "queued" || job.Status == "running" {
			return apiError{409, "AI_JOB_ACTIVE", "Cannot delete an active or queued AI analysis job"}
		}
		res := tx.Where(&models.AIAnalysisJob{ID: id, OwnerUserID: r.owner}).
			Clauses(clause.Not(clause.IN{Column: clause.Column{Name: "status"}, Values: []any{"queued", "running"}})).
			Delete(&models.AIAnalysisJob{})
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
