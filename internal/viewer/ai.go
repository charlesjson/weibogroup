package viewer

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/lib/pq"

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
)

func (s *Server) registerAI() {
	if !s.groups["ai"] {
		return
	}
	s.route("ai", "POST", "/api/ui/ai/context", s.aiContext)
	s.route("ai", "POST", "/api/ui/ai/summary", s.aiSummary)
	s.route("ai", "POST", "/api/ui/ai/ask", s.aiAsk)
	s.route("ai", "GET", "/api/ui/ai/jobs/{id}", s.getAIJob)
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
	var pqErr *pq.Error
	if errors.As(err, &pqErr) && pqErr.Code == "23505" {
		return true
	}
	return strings.Contains(strings.ToLower(err.Error()), "duplicate")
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

type aiJobRow struct {
	ID                    string
	AccountID             string
	GroupID               string
	FromDate              string
	ToDate                string
	Kind                  string
	Status                string
	Question              sql.NullString
	MessageCount          int64
	SampledMessageCount   int64
	ProcessedChunks       int64
	TotalChunks           int64
	UsedMessageCount      int64
	Truncated             bool
	Model                 sql.NullString
	Content               sql.NullString
	ErrorCode             sql.NullString
	Error                 sql.NullString
	PromptTemplateID      string
	PromptTemplateVersion int64
	PromptProfileID       sql.NullString
	PromptProfileVersion  sql.NullInt64
	PromptProfileName     sql.NullString
	CreatedAt             int64
	StartedAt             sql.NullInt64
	FinishedAt            sql.NullInt64
	ThroughMessageID      sql.NullString
}

const aiJobSelectColumns = `id, account_id, group_id, from_date, to_date, kind, status, question,
	message_count, sampled_message_count, processed_chunks, total_chunks, used_message_count,
	truncated, model, content, error_code, error, prompt_template_id, prompt_template_version,
	prompt_profile_id, prompt_profile_version, prompt_profile_name, created_at, started_at, finished_at,
	unread_snapshot->'ids'->>-1`

func scanAIJobRow(row interface{ Scan(...any) error }) (aiJobRow, error) {
	var j aiJobRow
	var truncInt int
	err := row.Scan(
		&j.ID, &j.AccountID, &j.GroupID, &j.FromDate, &j.ToDate, &j.Kind, &j.Status, &j.Question,
		&j.MessageCount, &j.SampledMessageCount, &j.ProcessedChunks, &j.TotalChunks, &j.UsedMessageCount,
		&truncInt, &j.Model, &j.Content, &j.ErrorCode, &j.Error, &j.PromptTemplateID, &j.PromptTemplateVersion,
		&j.PromptProfileID, &j.PromptProfileVersion, &j.PromptProfileName, &j.CreatedAt, &j.StartedAt, &j.FinishedAt,
		&j.ThroughMessageID,
	)
	j.Truncated = truncInt == 1
	return j, err
}

func publicAIAnalysisJob(j aiJobRow, reused *bool) object {
	out := object{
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
		"model":                 formatNullableText(j.Model),
		"content":               formatNullableText(j.Content),
		"errorCode":             formatNullableText(j.ErrorCode),
		"error":                 formatNullableText(j.Error),
		"promptTemplateId":      j.PromptTemplateID,
		"promptTemplateVersion": j.PromptTemplateVersion,
		"promptProfileId":       formatNullableText(j.PromptProfileID),
		"promptProfileVersion":  formatNullableInt(j.PromptProfileVersion),
		"promptProfileName":     formatNullableText(j.PromptProfileName),
	}
	if j.ThroughMessageID.Valid {
		out["throughMessageId"] = j.ThroughMessageID.String
	}
	if reused != nil {
		out["reused"] = *reused
	}
	return out
}

func publicAdminAIAnalysisJob(j aiJobRow) object {
	return object{
		"id":                    j.ID,
		"accountId":             j.AccountID,
		"groupId":               j.GroupID,
		"fromDate":              j.FromDate,
		"toDate":                j.ToDate,
		"kind":                  j.Kind,
		"status":                j.Status,
		"question":              formatNullableText(j.Question),
		"messageCount":          j.MessageCount,
		"sampledMessageCount":   j.SampledMessageCount,
		"processedChunks":       j.ProcessedChunks,
		"totalChunks":           j.TotalChunks,
		"usedMessageCount":      j.UsedMessageCount,
		"truncated":             j.Truncated,
		"model":                 formatNullableText(j.Model),
		"content":               formatNullableText(j.Content),
		"errorCode":             formatNullableText(j.ErrorCode),
		"error":                 formatNullableText(j.Error),
		"promptTemplateId":      j.PromptTemplateID,
		"promptTemplateVersion": j.PromptTemplateVersion,
		"promptProfileId":       formatNullableText(j.PromptProfileID),
		"promptProfileVersion":  formatNullableInt(j.PromptProfileVersion),
		"promptProfileName":     formatNullableText(j.PromptProfileName),
		"createdAt":             j.CreatedAt,
		"startedAt":             formatNullableInt(j.StartedAt),
		"finishedAt":            formatNullableInt(j.FinishedAt),
		"contentIsPreview":      true,
	}
}

func (s *Server) getAIJobForOwner(ctx context.Context, id, owner string) (aiJobRow, bool, error) {
	j, err := scanAIJobRow(s.db.QueryRowContext(ctx, `select `+aiJobSelectColumns+` from ai_analysis_jobs where id=$1 and owner_user_id=$2`, id, owner))
	if errors.Is(err, sql.ErrNoRows) {
		return aiJobRow{}, false, nil
	}
	if err != nil {
		return aiJobRow{}, false, err
	}
	return j, true, nil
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
	var groupName string
	err = s.db.QueryRowContext(r.Context(),
		`select g.name from groups g join accounts a on a.account_id=g.account_id where g.account_id=$1 and g.group_id=$2 and a.owner_user_id=$3`,
		accountID, groupID, r.owner,
	).Scan(&groupName)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, apiError{404, "GROUP_NOT_FOUND", "The requested group was not found"}
	}
	if err != nil {
		return nil, err
	}

	var totalCount int
	if err := s.db.QueryRowContext(r.Context(),
		`select count(*)::int from messages m join accounts a on a.account_id=m.account_id
		 where a.owner_user_id=$1 and m.account_id=$2 and m.group_id=$3 and m.is_deleted=0 and m.message_time>=$4 and m.message_time<=$5`,
		r.owner, accountID, groupID, *fromTs, *toTs,
	).Scan(&totalCount); err != nil {
		return nil, err
	}

	var openGapCount int
	if err := s.db.QueryRowContext(r.Context(), `
		select count(*)::int from (
			select s.gap_filled_at, row_number() over (partition by s.account_id, s.group_id order by s.id asc) as rn
			from crawl_sessions s
			join accounts a on a.account_id = s.account_id
			where s.account_id = $1 and s.group_id = $2 and a.owner_user_id = $3
			  and s.session_newest <> '0' and s.session_oldest <> '0'
		) t where rn > 1 and gap_filled_at is null
	`, accountID, groupID, r.owner).Scan(&openGapCount); err != nil {
		return nil, err
	}

	llmCfg, err := s.resolveEffectiveLLM(r.Context())
	if err != nil {
		return nil, err
	}
	sampled := min(totalCount, s.cfg.LLM.MaxMessages)
	return object{
		"enabled":             llmCfg.Enabled,
		"provider":            llmCfg.Provider,
		"baseUrl":             llmCfg.BaseURL,
		"configured":          llmCfg.Configured,
		"model":               llmCfg.Model,
		"groupName":           groupName,
		"from":                fromStr,
		"to":                  toStr,
		"messageCount":        totalCount,
		"sampledMessageCount": sampled,
		"truncated":           totalCount > sampled,
		"openGapCount":        openGapCount,
	}, nil
}

func (s *Server) submitViaAnalysisRPC(r *request, kind, question string) (any, error) {
	if s.analysisRPC == nil {
		return nil, apiError{503, "AI_SERVICE_UNAVAILABLE", "Analysis service unavailable"}
	}
	reply, err := s.analysisRPC.Submit(r.Context(), &pb.SubmitRequest{
		OwnerUserId: r.owner,
		Kind:        kind,
		AccountId:   txt(r.body["accountId"]),
		GroupId:     txt(r.body["groupId"]),
		From:        txt(r.body["from"]),
		To:          txt(r.body["to"]),
		Question:    question,
		AllowSend:   true,
	})
	if err != nil {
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
	args := bindings{r.owner}
	where := "owner_user_id=$1"
	if k := r.q.Get("kind"); k != "" {
		where += " and kind=" + args.add(k)
	}
	if st := r.q.Get("status"); st != "" {
		where += " and status=" + args.add(st)
	}
	var total int
	if err := s.db.QueryRowContext(r.Context(), "select count(*)::int from ai_analysis_jobs where "+where, args...).Scan(&total); err != nil {
		return nil, err
	}
	listArgs := append(bindings{}, args...)
	limParam := listArgs.add(limit)
	offParam := listArgs.add(offset)
	query := `select id, account_id, group_id, from_date, to_date, kind, status, question,
		message_count, sampled_message_count, processed_chunks, total_chunks, used_message_count,
		truncated, model, left(content, 160), error_code, error, prompt_template_id, prompt_template_version,
		prompt_profile_id, prompt_profile_version, prompt_profile_name, created_at, started_at, finished_at,
		NULL::text
		from ai_analysis_jobs where ` + where + ` order by created_at desc, id desc limit ` + limParam + ` offset ` + offParam
	rs, err := s.db.QueryContext(r.Context(), query, listArgs...)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	jobs := []object{}
	for rs.Next() {
		j, err := scanAIJobRow(rs)
		if err != nil {
			return nil, err
		}
		jobs = append(jobs, publicAdminAIAnalysisJob(j))
	}
	if err := rs.Err(); err != nil {
		return nil, err
	}
	return object{"total": total, "jobs": jobs}, nil
}

func scanPromptProfile(row interface{ Scan(...any) error }) (object, error) {
	var id, owner, name, overlay string
	var version, isDef int
	var createdAt, updatedAt int64
	if err := row.Scan(&id, &owner, &name, &overlay, &version, &isDef, &createdAt, &updatedAt); err != nil {
		return nil, err
	}
	return object{
		"id":            id,
		"ownerUserId":   owner,
		"name":          name,
		"promptOverlay": overlay,
		"version":       version,
		"isDefault":     isDef == 1,
		"createdAt":     createdAt,
		"updatedAt":     updatedAt,
	}, nil
}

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
	rs, err := s.db.QueryContext(r.Context(),
		`select id, owner_user_id, name, prompt_overlay, version, is_default, created_at, updated_at from ai_prompt_profiles where owner_user_id=$1 order by name asc`,
		r.owner,
	)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	profiles := []object{}
	for rs.Next() {
		p, err := scanPromptProfile(rs)
		if err != nil {
			return nil, err
		}
		profiles = append(profiles, p)
	}
	return object{"profiles": profiles}, rs.Err()
}

func (s *Server) createAIPromptProfile(r *request) (any, error) {
	name, overlay, err := normalizePromptProfileInput(txt(r.body["name"]), txt(r.body["promptOverlay"]))
	if err != nil {
		return nil, apiError{400, "INVALID_AI_PROMPT_PROFILE", err.Error()}
	}
	isDefault, _ := r.body["isDefault"].(bool)
	tx, err := s.db.BeginTx(r.Context(), nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	now := time.Now().Unix()
	if isDefault {
		if _, err := tx.ExecContext(r.Context(), `update ai_prompt_profiles set is_default=0, updated_at=$1 where owner_user_id=$2`, now, r.owner); err != nil {
			return nil, err
		}
	}
	defInt := 0
	if isDefault {
		defInt = 1
	}
	id := uuid.NewString()
	row := tx.QueryRowContext(r.Context(),
		`insert into ai_prompt_profiles (id, owner_user_id, name, prompt_overlay, version, is_default, created_at, updated_at)
		 values ($1,$2,$3,$4,1,$5,$6,$7)
		 returning id, owner_user_id, name, prompt_overlay, version, is_default, created_at, updated_at`,
		id, r.owner, name, overlay, defInt, now, now,
	)
	created, err := scanPromptProfile(row)
	if err != nil {
		if isUniqueViolation(err) {
			return nil, apiError{409, "AI_PROMPT_PROFILE_CONFLICT", "A prompt profile with this name already exists"}
		}
		return nil, apiError{400, "INVALID_AI_PROMPT_PROFILE", err.Error()}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	r.status = 201
	return created, nil
}

func (s *Server) updateAIPromptProfile(r *request) (any, error) {
	id := r.PathValue("id")
	tx, err := s.db.BeginTx(r.Context(), nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	var curName, curOverlay string
	var curVersion, curDef int
	err = tx.QueryRowContext(r.Context(),
		`select name, prompt_overlay, version, is_default from ai_prompt_profiles where id=$1 and owner_user_id=$2 for update`,
		id, r.owner,
	).Scan(&curName, &curOverlay, &curVersion, &curDef)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, apiError{404, "AI_PROMPT_PROFILE_NOT_FOUND", "The prompt profile was not found"}
	}
	if err != nil {
		return nil, err
	}

	nextName := curName
	if rawName, hasName := r.body["name"]; hasName {
		n, _, nerr := normalizePromptProfileInput(txt(rawName), curOverlay)
		if nerr != nil {
			return nil, apiError{400, "INVALID_AI_PROMPT_PROFILE", nerr.Error()}
		}
		nextName = n
	}
	nextOverlay := curOverlay
	if rawOverlay, hasOverlay := r.body["promptOverlay"]; hasOverlay {
		_, o, oerr := normalizePromptProfileInput(nextName, txt(rawOverlay))
		if oerr != nil {
			return nil, apiError{400, "INVALID_AI_PROMPT_PROFILE", oerr.Error()}
		}
		nextOverlay = o
	}
	nextVersion := curVersion
	if nextOverlay != curOverlay {
		nextVersion++
	}
	nextDef := curDef
	now := time.Now().Unix()
	if v, hasDef := r.body["isDefault"].(bool); hasDef {
		if v {
			nextDef = 1
			if _, err := tx.ExecContext(r.Context(), `update ai_prompt_profiles set is_default=0, updated_at=$1 where owner_user_id=$2`, now, r.owner); err != nil {
				return nil, err
			}
		} else {
			nextDef = 0
		}
	}

	updated, err := scanPromptProfile(tx.QueryRowContext(r.Context(),
		`update ai_prompt_profiles set name=$1, prompt_overlay=$2, version=$3, is_default=$4, updated_at=$5 where id=$6
		 returning id, owner_user_id, name, prompt_overlay, version, is_default, created_at, updated_at`,
		nextName, nextOverlay, nextVersion, nextDef, now, id,
	))
	if err != nil {
		if isUniqueViolation(err) {
			return nil, apiError{409, "AI_PROMPT_PROFILE_CONFLICT", "A prompt profile with this name already exists"}
		}
		return nil, apiError{400, "INVALID_AI_PROMPT_PROFILE", err.Error()}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return updated, nil
}

func (s *Server) deleteAIPromptProfile(r *request) (any, error) {
	res, err := s.db.ExecContext(r.Context(), `delete from ai_prompt_profiles where id=$1 and owner_user_id=$2`, r.PathValue("id"), r.owner)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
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
	ID              string
	OwnerUserID     string
	AccountID       string
	GroupID         string
	Enabled         bool
	TimeZone        string
	ScheduledTime   string
	Prompt          sql.NullString
	PromptProfileID sql.NullString
	NextRunDate     string
	CreatedAt       int64
	UpdatedAt       int64
}

func scanAISchedule(row interface{ Scan(...any) error }) (aiScheduleRow, error) {
	var sc aiScheduleRow
	var enabledInt int
	err := row.Scan(
		&sc.ID, &sc.OwnerUserID, &sc.AccountID, &sc.GroupID, &enabledInt,
		&sc.TimeZone, &sc.ScheduledTime, &sc.Prompt, &sc.PromptProfileID,
		&sc.NextRunDate, &sc.CreatedAt, &sc.UpdatedAt,
	)
	sc.Enabled = enabledInt == 1
	return sc, err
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

const aiScheduleColumns = `id, owner_user_id, account_id, group_id, enabled, time_zone, scheduled_time, prompt, prompt_profile_id, next_run_date, created_at, updated_at`

func (s *Server) currentEpoch(ctx context.Context) (int64, error) {
	var now int64
	err := s.db.QueryRowContext(ctx, `select floor(extract(epoch from now()))::bigint`).Scan(&now)
	return now, err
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
	loc, err := (workerconfig.Application{Config: workerconfig.Config{Timezone: tz}}).Location()
	if err != nil {
		return nil, apiError{400, "INVALID_TIMEZONE", "timezone must be a valid IANA time zone"}
	}
	schedTime := txt(r.body["time"])
	if schedTime == "" {
		schedTime = "00:10"
	}
	if !aiDailyTimePattern.MatchString(schedTime) {
		return nil, apiError{400, "INVALID_SCHEDULE_TIME", "time must be a daily HH:mm value"}
	}
	prompt := jsvalue.Trim(txt(r.body["prompt"]))
	promptProfileID := txt(r.body["promptProfileId"])
	if promptProfileID != "" {
		var exists bool
		if err := s.db.QueryRowContext(r.Context(), `select exists(select 1 from ai_prompt_profiles where id=$1 and owner_user_id=$2)`, promptProfileID, r.owner).Scan(&exists); err != nil {
			return nil, err
		}
		if !exists {
			return nil, apiError{404, "AI_PROMPT_PROFILE_NOT_FOUND", "The prompt profile was not found"}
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
	sc, err := scanAISchedule(s.db.QueryRowContext(r.Context(),
		`insert into ai_summary_schedules (id, owner_user_id, account_id, group_id, enabled, time_zone, scheduled_time, prompt, prompt_profile_id, next_run_date, created_at, updated_at)
		 values ($1,$2,$3,$4,1,$5,$6,$7,$8,$9,$10,$11)
		 returning `+aiScheduleColumns,
		id, r.owner, accountID, groupID, tz, schedTime, opt(prompt), opt(promptProfileID), nextRunDate, localNow, localNow,
	))
	if err != nil {
		return nil, err
	}
	r.status = 201
	return publicAISchedule(sc), nil
}

func (s *Server) listAISchedules(r *request) (any, error) {
	args := bindings{r.owner}
	where := "owner_user_id=$1"
	if acc := r.q.Get("accountId"); acc != "" {
		where += " and account_id=" + args.add(acc)
	}
	if grp := r.q.Get("groupId"); grp != "" {
		where += " and group_id=" + args.add(grp)
	}
	rs, err := s.db.QueryContext(r.Context(),
		`select `+aiScheduleColumns+` from ai_summary_schedules where `+where+` order by scheduled_time asc, updated_at desc, id asc`,
		args...,
	)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	list := []object{}
	for rs.Next() {
		sc, err := scanAISchedule(rs)
		if err != nil {
			return nil, err
		}
		list = append(list, publicAISchedule(sc))
	}
	return object{"schedules": list}, rs.Err()
}

func (s *Server) updateAISchedule(r *request) (any, error) {
	id := r.PathValue("id")
	tx, err := s.db.BeginTx(r.Context(), nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	existing, err := scanAISchedule(tx.QueryRowContext(r.Context(),
		`select `+aiScheduleColumns+` from ai_summary_schedules where id=$1 and owner_user_id=$2 for update`,
		id, r.owner,
	))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, apiError{404, "AI_SUMMARY_SCHEDULE_NOT_FOUND", "The summary schedule was not found"}
	}
	if err != nil {
		return nil, err
	}

	tz := existing.TimeZone
	if rawTZ, has := r.body["timezone"]; has && rawTZ != nil {
		tz = jsvalue.Trim(txt(rawTZ))
	}
	loc, err := (workerconfig.Application{Config: workerconfig.Config{Timezone: tz}}).Location()
	if err != nil {
		return nil, apiError{400, "INVALID_TIMEZONE", "timezone must be a valid IANA time zone"}
	}
	schedTime := existing.ScheduledTime
	if rawTime, has := r.body["time"]; has && rawTime != nil {
		schedTime = txt(rawTime)
	}
	if !aiDailyTimePattern.MatchString(schedTime) {
		return nil, apiError{400, "INVALID_SCHEDULE_TIME", "time must be a daily HH:mm value"}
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
		return nil, err
	}
	nextRunDate := existing.NextRunDate
	if shouldResetNextRun {
		nextRunDate, err = initialNextRunDate(now, loc, schedTime)
		if err != nil {
			return nil, err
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
			var exists bool
			if err := tx.QueryRowContext(r.Context(), `select exists(select 1 from ai_prompt_profiles where id=$1 and owner_user_id=$2)`, trimmed, r.owner).Scan(&exists); err != nil {
				return nil, err
			}
			if !exists {
				return nil, apiError{404, "AI_PROMPT_PROFILE_NOT_FOUND", "The prompt profile was not found"}
			}
			nextProfileID = sql.NullString{String: trimmed, Valid: true}
		}
	}
	enabledInt := 0
	if nextEnabled {
		enabledInt = 1
	}
	updated, err := scanAISchedule(tx.QueryRowContext(r.Context(),
		`update ai_summary_schedules set enabled=$1, time_zone=$2, scheduled_time=$3, prompt=$4, prompt_profile_id=$5, next_run_date=$6, updated_at=$7
		 where id=$8 and owner_user_id=$9 returning `+aiScheduleColumns,
		enabledInt, tz, schedTime, nextPrompt, nextProfileID, nextRunDate, time.Now().Unix(), id, r.owner,
	))
	if err != nil {
		return nil, err
	}
	if timingChanged || !nextEnabled {
		if _, err := tx.ExecContext(r.Context(),
			`update ai_summary_schedule_runs set status='cancelled', updated_at=$1, error='The schedule was changed or disabled before this run was submitted.'
			 where schedule_id=$2 and status='pending'`,
			now, id,
		); err != nil {
			return nil, err
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	return publicAISchedule(updated), nil
}

func (s *Server) deleteAISchedule(r *request) (any, error) {
	res, err := s.db.ExecContext(r.Context(), `delete from ai_summary_schedules where id=$1 and owner_user_id=$2`, r.PathValue("id"), r.owner)
	if err != nil {
		return nil, err
	}
	if n, _ := res.RowsAffected(); n == 0 {
		return nil, apiError{404, "AI_SUMMARY_SCHEDULE_NOT_FOUND", "The summary schedule was not found"}
	}
	r.status = 204
	return nil, nil
}

type aiScheduleRunRow struct {
	ID          string
	ScheduleID  string
	RunDate     string
	SummaryDate string
	Status      string
	JobID       sql.NullString
	Attempts    int
	Error       sql.NullString
}

func (s *Server) publicAIScheduleRun(ctx context.Context, owner string, run aiScheduleRunRow) (object, error) {
	var jobObj any
	if run.JobID.Valid && run.JobID.String != "" {
		if j, ok, err := s.getAIJobForOwner(ctx, run.JobID.String, owner); err == nil && ok {
			jobObj = publicAIAnalysisJob(j, nil)
		} else if err != nil {
			return nil, err
		}
	}
	return object{
		"id":          run.ID,
		"runDate":     run.RunDate,
		"summaryDate": run.SummaryDate,
		"status":      run.Status,
		"attempts":    run.Attempts,
		"error":       formatNullableText(run.Error),
		"job":         jobObj,
	}, nil
}

func (s *Server) triggerAISchedule(r *request) (any, error) {
	id := r.PathValue("id")
	var enabledInt int
	err := s.db.QueryRowContext(r.Context(), `select enabled from ai_summary_schedules where id=$1 and owner_user_id=$2`, id, r.owner).Scan(&enabledInt)
	if errors.Is(err, sql.ErrNoRows) {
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

	tx, err := s.db.BeginTx(r.Context(), nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	sc, err := scanAISchedule(tx.QueryRowContext(r.Context(),
		`select `+aiScheduleColumns+` from ai_summary_schedules where id=$1 and owner_user_id=$2 and enabled=1 for update`,
		id, r.owner,
	))
	if errors.Is(err, sql.ErrNoRows) {
		return nil, apiError{409, "AI_SUMMARY_SCHEDULE_DISABLED", "Enable the summary schedule before triggering it manually"}
	}
	if err != nil {
		return nil, err
	}
	loc, err := (workerconfig.Application{Config: workerconfig.Config{Timezone: sc.TimeZone}}).Location()
	if err != nil {
		loc = time.UTC
	}
	localDate, _ := localScheduleClock(now, loc)
	summaryDate, err := addCalendarDays(localDate, -1)
	if err != nil {
		return nil, err
	}

	runID := uuid.NewString()
	inserted := false
	var run aiScheduleRunRow
	err = tx.QueryRowContext(r.Context(),
		`insert into ai_summary_schedule_runs (id, schedule_id, run_date, summary_date, status, attempts, next_attempt_at, created_at, updated_at)
		 values ($1,$2,$3,$4,'pending',0,$5,$6,$7)
		 on conflict (schedule_id, run_date) do nothing
		 returning id, schedule_id, run_date, summary_date, status, job_id, attempts, error`,
		runID, sc.ID, localDate, summaryDate, now, now, now,
	).Scan(&run.ID, &run.ScheduleID, &run.RunDate, &run.SummaryDate, &run.Status, &run.JobID, &run.Attempts, &run.Error)
	if err == nil {
		inserted = true
	} else if errors.Is(err, sql.ErrNoRows) {
		err = tx.QueryRowContext(r.Context(),
			`select id, schedule_id, run_date, summary_date, status, job_id, attempts, error from ai_summary_schedule_runs where schedule_id=$1 and run_date=$2 limit 1`,
			sc.ID, localDate,
		).Scan(&run.ID, &run.ScheduleID, &run.RunDate, &run.SummaryDate, &run.Status, &run.JobID, &run.Attempts, &run.Error)
		if err != nil {
			return nil, err
		}
	} else {
		return nil, err
	}

	if !inserted && run.Status == "submitted" {
		jobFailed := !run.JobID.Valid || run.JobID.String == ""
		if !jobFailed {
			var jStatus string
			if jerr := tx.QueryRowContext(r.Context(), `select status from ai_analysis_jobs where id=$1`, run.JobID.String).Scan(&jStatus); errors.Is(jerr, sql.ErrNoRows) || jStatus == "failed" {
				jobFailed = true
			}
		}
		if jobFailed {
			oldJobID := run.JobID
			err = tx.QueryRowContext(r.Context(),
				`update ai_summary_schedule_runs set status='pending', job_id=null, next_attempt_at=$1, error=null, updated_at=$2
				 where id=$3 and status='submitted'
				 returning id, schedule_id, run_date, summary_date, status, job_id, attempts, error`,
				now, now, run.ID,
			).Scan(&run.ID, &run.ScheduleID, &run.RunDate, &run.SummaryDate, &run.Status, &run.JobID, &run.Attempts, &run.Error)
			if err == nil && oldJobID.Valid && oldJobID.String != "" {
				_, _ = tx.ExecContext(r.Context(),
					`update ai_analysis_jobs set schedule_run_id=null, updated_at=$1 where id=$2 and owner_user_id=$3 and kind='summary' and status='failed' and schedule_run_id=$4`,
					now, oldJobID.String, r.owner, run.ID,
				)
			}
		}
	}
	if sc.NextRunDate == localDate {
		if nextDay, derr := addCalendarDays(localDate, 1); derr == nil {
			_, _ = tx.ExecContext(r.Context(), `update ai_summary_schedules set next_run_date=$1, updated_at=$2 where id=$3`, nextDay, now, sc.ID)
		}
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}

	if s.aiScheduler != nil {
		s.aiScheduler.tick(r.Context(), &now)
	}
	var current aiScheduleRunRow
	if err := s.db.QueryRowContext(r.Context(),
		`select r.id, r.schedule_id, r.run_date, r.summary_date, r.status, r.job_id, r.attempts, r.error
		 from ai_summary_schedule_runs r join ai_summary_schedules s on s.id=r.schedule_id
		 where r.id=$1 and s.owner_user_id=$2`,
		run.ID, r.owner,
	).Scan(&current.ID, &current.ScheduleID, &current.RunDate, &current.SummaryDate, &current.Status, &current.JobID, &current.Attempts, &current.Error); err == nil {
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
	var exists bool
	if err := s.db.QueryRowContext(r.Context(), `select exists(select 1 from ai_summary_schedules where id=$1 and owner_user_id=$2)`, id, r.owner).Scan(&exists); err != nil {
		return nil, err
	}
	if !exists {
		return nil, apiError{404, "AI_SUMMARY_SCHEDULE_NOT_FOUND", "The summary schedule was not found"}
	}
	limit := r.num("limit", 10)
	if limit < 1 {
		limit = 1
	} else if limit > 100 {
		limit = 100
	}
	rs, err := s.db.QueryContext(r.Context(),
		`select r.id, r.schedule_id, r.run_date, r.summary_date, r.status, r.job_id, r.attempts, r.error
		 from ai_summary_schedule_runs r join ai_summary_schedules s on s.id=r.schedule_id
		 where r.schedule_id=$1 and s.owner_user_id=$2
		 order by r.run_date desc, r.created_at desc, r.id desc limit $3`,
		id, r.owner, limit,
	)
	if err != nil {
		return nil, err
	}
	defer rs.Close()
	var runs []aiScheduleRunRow
	for rs.Next() {
		var run aiScheduleRunRow
		if err := rs.Scan(&run.ID, &run.ScheduleID, &run.RunDate, &run.SummaryDate, &run.Status, &run.JobID, &run.Attempts, &run.Error); err != nil {
			return nil, err
		}
		runs = append(runs, run)
	}
	if err := rs.Err(); err != nil {
		return nil, err
	}
	out := make([]object, 0, len(runs))
	for _, run := range runs {
		item, err := s.publicAIScheduleRun(r.Context(), r.owner, run)
		if err != nil {
			return nil, err
		}
		out = append(out, item)
	}
	return object{"runs": out}, nil
}

func (s *Server) createUnreadSummary(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	groupID := r.PathValue("groupId")
	headLimit := (historicalSummaryMessageLimit + 1) / 2
	tailLimit := historicalSummaryMessageLimit / 2

	orderExpr := "coalesce(m.message_time,0), " + models.MessageIDOrder + ", m.message_id"
	unreadWhere := `m.account_id = g.account_id and m.group_id = g.group_id and m.is_deleted = 0
		and (coalesce(m.message_time,0), ` + models.MessageIDOrder + `, m.message_id) >
		(coalesce(rp.message_time,-1), ` + midOrder("rp.message_id") + `, rp.message_id)`

	var idsJSON []byte
	var total int
	var earliest, latest sql.NullInt64
	err := s.db.QueryRowContext(r.Context(), `
		select sample.ids, sample.total, sample.earliest, sample.latest
		from groups g
		join accounts a on a.account_id = g.account_id
		left join group_read_positions rp on rp.account_id = g.account_id and rp.group_id = g.group_id and rp.owner_user_id = a.owner_user_id
		cross join lateral (
			select coalesce(jsonb_agg(message_id order by position), '[]'::jsonb) as ids,
				coalesce(max(total),0)::int as total, min(message_time) as earliest, max(message_time) as latest
			from (
				select m.message_id, m.message_time, row_number() over (order by `+orderExpr+`) as position,
					count(*) over () as total from messages m where `+unreadWhere+`
			) ranked
			where position <= $4 or position > total - $5
		) sample
		where a.owner_user_id = $1 and g.account_id = $2 and g.group_id = $3`,
		r.owner, accountID, groupID, headLimit, tailLimit,
	).Scan(&idsJSON, &total, &earliest, &latest)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, apiError{404, "GROUP_NOT_FOUND", "Group not found"}
	}
	if err != nil {
		return nil, err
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

	var activeCount int
	if err := s.db.QueryRowContext(r.Context(),
		`select count(*)::int from ai_analysis_jobs where owner_user_id=$1 and status in ('queued','running')`,
		r.owner,
	).Scan(&activeCount); err != nil {
		return nil, err
	}
	if activeCount >= s.cfg.LLM.MaxQueuedJobsPerUser {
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

	var ids []string
	_ = json.Unmarshal(idsJSON, &ids)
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

	tx, err := s.db.BeginTx(r.Context(), nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()

	if _, err := tx.ExecContext(r.Context(), `select pg_advisory_xact_lock(hashtext($1))`, fmt.Sprintf("weibogroup:ai-analysis:%s", r.owner)); err != nil {
		return nil, err
	}
	existing, err := scanAIJobRow(tx.QueryRowContext(r.Context(),
		`select `+aiJobSelectColumns+` from ai_analysis_jobs
		 where owner_user_id=$1 and account_id=$2 and group_id=$3 and from_date=$4 and to_date=$5 and kind='summary'
		   and question is null and unread_snapshot=$6::jsonb and summary_prompt is null
		   and prompt_template_id='conversation.summary.v1' and prompt_template_version=1
		   and prompt_profile_id is null and prompt_profile_version is null
		   and time_zone=$7 and allow_send=0 and schedule_run_id is null and status in ('queued','running')
		 order by created_at desc, id desc limit 1`,
		r.owner, accountID, groupID, fromDate, toDate, string(snapshotJSON), s.cfg.Timezone,
	))
	if err == nil {
		if cerr := tx.Commit(); cerr != nil {
			return nil, cerr
		}
		reused := true
		r.status = 202
		return publicAIAnalysisJob(existing, &reused), nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}

	var txActive int
	if err := tx.QueryRowContext(r.Context(),
		`select count(*)::int from ai_analysis_jobs where owner_user_id=$1 and status in ('queued','running')`,
		r.owner,
	).Scan(&txActive); err != nil {
		return nil, err
	}
	if txActive >= s.cfg.LLM.MaxQueuedJobsPerUser {
		return nil, apiError{429, "AI_QUEUE_LIMITED", "Too many queued AI analysis jobs; try again later"}
	}

	jobID := uuid.NewString()
	now := time.Now().Unix()
	created, err := scanAIJobRow(tx.QueryRowContext(r.Context(),
		`insert into ai_analysis_jobs (
			id, owner_user_id, account_id, group_id, from_date, to_date, kind, question, summary_prompt,
			unread_snapshot, prompt_template_id, prompt_template_version, prompt_profile_id, prompt_profile_version,
			prompt_profile_name, time_zone, allow_send, status, claim_token, run_attempts, write_started_at,
			schedule_run_id, message_count, sampled_message_count, processed_chunks, total_chunks, used_message_count,
			truncated, error_code, created_at, updated_at
		) values (
			$1,$2,$3,$4,$5,$6,'summary',null,null,$7::jsonb,'conversation.summary.v1',1,null,null,null,$8,0,'queued',null,0,null,null,$9,$10,0,0,0,$11,null,$12,$13
		) returning `+aiJobSelectColumns,
		jobID, r.owner, accountID, groupID, fromDate, toDate, string(snapshotJSON), s.cfg.Timezone, total, sampled, truncInt, now, now,
	))
	if err != nil {
		return nil, err
	}
	if err := tx.Commit(); err != nil {
		return nil, err
	}
	reused := false
	r.status = 202
	return publicAIAnalysisJob(created, &reused), nil
}

func extractCitations(content, publicBaseURL, accountID, groupID string) []object {
	matches := aiCitationPattern.FindAllStringSubmatch(content, -1)
	if len(matches) == 0 {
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
			u, err := url.Parse(publicBaseURL)
			if err != nil {
				continue
			}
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
	j, err := scanAIJobRow(s.db.QueryRowContext(r.Context(),
		`select `+aiJobSelectColumns+` from ai_analysis_jobs where id=$1 and owner_user_id=$2 and unread_snapshot is not null`,
		id, r.owner,
	))
	if errors.Is(err, sql.ErrNoRows) {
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

// Unused sha256 import guard for future token helpers if needed
var _ = sha256.Size
