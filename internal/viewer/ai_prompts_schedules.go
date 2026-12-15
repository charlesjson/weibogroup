package viewer

import (
	"context"
	"database/sql"
	"errors"
	"regexp"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
)

var aiDailyTimePattern = regexp.MustCompile(`^([01]\d|2[0-3]):[0-5]\d$`)

func publicPromptProfile(p models.AIPromptProfile) object {
	return object{
		"id":            p.ID,
		"ownerUserId":   p.OwnerUserID,
		"name":          p.Name,
		"promptOverlay": p.PromptOverlay,
		"version":       p.Version,
		"isDefault":     p.IsDefault == 1,
		"createdAt":     p.CreatedAt,
		"updatedAt":     p.UpdatedAt,
	}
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

func clearDefaultPromptProfiles(tx *gorm.DB, owner string, now int64) error {
	return tx.Model(&models.AIPromptProfile{}).
		Where(&models.AIPromptProfile{OwnerUserID: owner}).
		Updates(map[string]any{"is_default": 0, "updated_at": now}).Error
}

func (s *Server) listAIPromptProfiles(r *request) (any, error) {
	var rows []models.AIPromptProfile
	if err := s.gdb(r.Context()).
		Where(&models.AIPromptProfile{OwnerUserID: r.owner}).
		Clauses(clause.OrderBy{Columns: []clause.OrderByColumn{{Column: clause.Column{Name: "name"}}}}).
		Find(&rows).Error; err != nil {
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
			if err := clearDefaultPromptProfiles(tx, r.owner, now); err != nil {
				return err
			}
		}
		defInt := 0
		if isDefault {
			defInt = 1
		}
		rec := models.AIPromptProfile{
			ID:            uuid.NewString(),
			OwnerUserID:   r.owner,
			Name:          name,
			PromptOverlay: overlay,
			Version:       1,
			IsDefault:     defInt,
			CreatedAt:     now,
			UpdatedAt:     now,
		}
		if err := tx.Create(&rec).Error; err != nil {
			if isUniqueViolation(err) {
				return apiError{409, "AI_PROMPT_PROFILE_CONFLICT", "A prompt profile with this name already exists"}
			}
			return err
		}
		created = publicPromptProfile(rec)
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
			Where(&models.AIPromptProfile{ID: id, OwnerUserID: r.owner}).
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
				if err := clearDefaultPromptProfiles(tx, r.owner, now); err != nil {
					return err
				}
			} else {
				nextDef = 0
			}
		}

		if err := tx.Model(&models.AIPromptProfile{}).
			Where(&models.AIPromptProfile{ID: id, OwnerUserID: r.owner}).
			Updates(map[string]any{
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
		cur.Name = nextName
		cur.PromptOverlay = nextOverlay
		cur.Version = nextVersion
		cur.IsDefault = nextDef
		cur.UpdatedAt = now
		updated = publicPromptProfile(cur)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return updated, nil
}

func (s *Server) deleteAIPromptProfile(r *request) (any, error) {
	res := s.gdb(r.Context()).Where(&models.AIPromptProfile{ID: r.PathValue("id"), OwnerUserID: r.owner}).Delete(&models.AIPromptProfile{})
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

// aiScheduleRow and aiScheduleColumns are retained for ai_scheduler.go.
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

const aiScheduleColumns = `id, owner_user_id, account_id, group_id, enabled = 1 AS enabled, time_zone, scheduled_time, prompt, prompt_profile_id, next_run_date, created_at, updated_at`

func publicAISchedule(sc models.AISummarySchedule) object {
	return object{
		"id":              sc.ID,
		"accountId":       sc.AccountID,
		"groupId":         sc.GroupID,
		"enabled":         sc.Enabled == 1,
		"time":            sc.ScheduledTime,
		"timezone":        sc.TimeZone,
		"prompt":          formatNullableStrPtr(sc.Prompt),
		"promptProfileId": formatNullableStrPtr(sc.PromptProfileID),
		"nextRunDate":     sc.NextRunDate,
		"createdAt":       sc.CreatedAt,
		"updatedAt":       sc.UpdatedAt,
	}
}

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

func validateScheduleTime(schedTime string) error {
	if !aiDailyTimePattern.MatchString(schedTime) {
		return apiError{400, "INVALID_SCHEDULE_TIME", "time must be a daily HH:mm value"}
	}
	return nil
}

func requireOwnedPromptProfile(db *gorm.DB, id, owner string) error {
	var count int64
	if err := db.Model(&models.AIPromptProfile{}).
		Where(&models.AIPromptProfile{ID: id, OwnerUserID: owner}).
		Limit(1).
		Count(&count).Error; err != nil {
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
	db := s.gdb(r.Context())
	if _, ok, err := findOwnedGroup(db, r.owner, accountID, groupID); err != nil {
		return nil, err
	} else if !ok {
		return nil, apiError{404, "GROUP_NOT_FOUND", "The group was not found"}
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
	if err := validateScheduleTime(schedTime); err != nil {
		return nil, err
	}
	prompt := jsvalue.Trim(txt(r.body["prompt"]))
	promptProfileID := jsvalue.Trim(txt(r.body["promptProfileId"]))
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
	rec := models.AISummarySchedule{
		ID:              uuid.NewString(),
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
	if err := db.Create(&rec).Error; err != nil {
		return nil, err
	}
	r.status = 201
	return publicAISchedule(rec), nil
}

func (s *Server) listAISchedules(r *request) (any, error) {
	var rows []models.AISummarySchedule
	if err := s.gdb(r.Context()).
		Where(&models.AISummarySchedule{
			OwnerUserID: r.owner,
			AccountID:   r.q.Get("accountId"),
			GroupID:     r.q.Get("groupId"),
		}).
		Clauses(clause.OrderBy{Columns: []clause.OrderByColumn{
			{Column: clause.Column{Name: "scheduled_time"}},
			{Column: clause.Column{Name: "updated_at"}, Desc: true},
			{Column: clause.Column{Name: "id"}},
		}}).
		Find(&rows).Error; err != nil {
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
		var existing models.AISummarySchedule
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where(&models.AISummarySchedule{ID: id, OwnerUserID: r.owner}).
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
		if err := validateScheduleTime(schedTime); err != nil {
			return err
		}
		existingEnabled := existing.Enabled == 1
		nextEnabled := existingEnabled
		if v, has := r.body["enabled"].(bool); has {
			nextEnabled = v
		}
		timingChanged := tz != existing.TimeZone || schedTime != existing.ScheduledTime
		reenabled := nextEnabled && !existingEnabled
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
				nextPrompt = nil
			} else {
				nextPrompt = &trimmed
			}
		}
		nextProfileID := existing.PromptProfileID
		if rawPID, has := r.body["promptProfileId"]; has {
			trimmed := jsvalue.Trim(txt(rawPID))
			if rawPID == nil || trimmed == "" {
				nextProfileID = nil
			} else {
				if err := requireOwnedPromptProfile(tx, trimmed, r.owner); err != nil {
					return err
				}
				nextProfileID = &trimmed
			}
		}
		enabledInt := 0
		if nextEnabled {
			enabledInt = 1
		}
		localNow := time.Now().Unix()
		if err := tx.Model(&models.AISummarySchedule{}).
			Where(&models.AISummarySchedule{ID: id, OwnerUserID: r.owner}).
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
				Where(&models.AISummaryScheduleRun{ScheduleID: id, Status: "pending"}).
				Updates(map[string]any{
					"status":     "cancelled",
					"updated_at": now,
					"error":      "The schedule was changed or disabled before this run was submitted.",
				}).Error; err != nil {
				return err
			}
		}
		existing.Enabled = enabledInt
		existing.TimeZone = tz
		existing.ScheduledTime = schedTime
		existing.Prompt = nextPrompt
		existing.PromptProfileID = nextProfileID
		existing.NextRunDate = nextRunDate
		existing.UpdatedAt = localNow
		out = publicAISchedule(existing)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

func (s *Server) deleteAISchedule(r *request) (any, error) {
	res := s.gdb(r.Context()).Where(&models.AISummarySchedule{ID: r.PathValue("id"), OwnerUserID: r.owner}).Delete(&models.AISummarySchedule{})
	if res.Error != nil {
		return nil, res.Error
	}
	if res.RowsAffected == 0 {
		return nil, apiError{404, "AI_SUMMARY_SCHEDULE_NOT_FOUND", "The summary schedule was not found"}
	}
	r.status = 204
	return nil, nil
}

func formatAIScheduleRun(run models.AISummaryScheduleRun, job *models.AIAnalysisJob) object {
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
		"error":       formatNullableStrPtr(run.Error),
		"job":         jobObj,
	}
}

func (s *Server) publicAIScheduleRun(ctx context.Context, owner string, run models.AISummaryScheduleRun) (object, error) {
	var job *models.AIAnalysisJob
	if run.JobID != nil && *run.JobID != "" {
		if j, ok, err := s.getAIJobForOwner(ctx, *run.JobID, owner); err == nil && ok {
			job = &j
		} else if err != nil {
			return nil, err
		}
	}
	return formatAIScheduleRun(run, job), nil
}

func (s *Server) triggerAISchedule(r *request) (any, error) {
	id := r.PathValue("id")
	var scCheck models.AISummarySchedule
	err := s.gdb(r.Context()).Select("id", "enabled").
		Where(&models.AISummarySchedule{ID: id, OwnerUserID: r.owner}).
		Take(&scCheck).Error
	if isNotFound(err) {
		return nil, apiError{404, "AI_SUMMARY_SCHEDULE_NOT_FOUND", "The summary schedule was not found"}
	}
	if err != nil {
		return nil, err
	}
	if scCheck.Enabled != 1 {
		return nil, apiError{409, "AI_SUMMARY_SCHEDULE_DISABLED", "Enable the summary schedule before triggering it manually"}
	}
	now, err := s.currentEpoch(r.Context())
	if err != nil {
		return nil, err
	}

	var run models.AISummaryScheduleRun
	err = s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var sc models.AISummarySchedule
		err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where(&models.AISummarySchedule{ID: id, OwnerUserID: r.owner, Enabled: 1}).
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
			Create(&rec)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected > 0 {
			inserted = true
			run = rec
		} else {
			if err := tx.Where(&models.AISummaryScheduleRun{ScheduleID: sc.ID, RunDate: localDate}).Take(&run).Error; err != nil {
				return err
			}
		}

		if !inserted && run.Status == "submitted" {
			jobFailed := run.JobID == nil || *run.JobID == ""
			if !jobFailed {
				var jRow models.AIAnalysisJob
				if jerr := tx.Select("status").Where(&models.AIAnalysisJob{ID: *run.JobID}).Take(&jRow).Error; isNotFound(jerr) || jRow.Status == "failed" {
					jobFailed = true
				}
			}
			if jobFailed {
				oldJobID := run.JobID
				if uerr := tx.Model(&models.AISummaryScheduleRun{}).
					Where(&models.AISummaryScheduleRun{ID: run.ID, Status: "submitted"}).
					Updates(map[string]any{
						"status":          "pending",
						"job_id":          nil,
						"next_attempt_at": now,
						"error":           nil,
						"updated_at":      now,
					}).Error; uerr == nil {
					run.Status = "pending"
					run.JobID = nil
					run.Error = nil
					if oldJobID != nil && *oldJobID != "" {
						_ = tx.Model(&models.AIAnalysisJob{}).
							Where(&models.AIAnalysisJob{
								ID:            *oldJobID,
								OwnerUserID:   r.owner,
								Kind:          "summary",
								Status:        "failed",
								ScheduleRunID: &run.ID,
							}).
							Updates(map[string]any{"schedule_run_id": nil, "updated_at": now}).Error
					}
				}
			}
		}
		if sc.NextRunDate == localDate {
			if nextDay, derr := addCalendarDays(localDate, 1); derr == nil {
				_ = tx.Model(&models.AISummarySchedule{}).
					Where(&models.AISummarySchedule{ID: sc.ID}).
					Updates(map[string]any{"next_run_date": nextDay, "updated_at": now}).Error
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
	var current models.AISummaryScheduleRun
	if err := s.gdb(r.Context()).
		Where(&models.AISummaryScheduleRun{ID: run.ID, ScheduleID: id}).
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
	if err := db.Model(&models.AISummarySchedule{}).
		Where(&models.AISummarySchedule{ID: id, OwnerUserID: r.owner}).
		Limit(1).
		Count(&count).Error; err != nil {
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
	var runs []models.AISummaryScheduleRun
	if err := db.Where(&models.AISummaryScheduleRun{ScheduleID: id}).
		Clauses(clause.OrderBy{Columns: []clause.OrderByColumn{
			{Column: clause.Column{Name: "run_date"}, Desc: true},
			{Column: clause.Column{Name: "created_at"}, Desc: true},
			{Column: clause.Column{Name: "id"}, Desc: true},
		}}).
		Limit(limit).
		Find(&runs).Error; err != nil {
		return nil, err
	}
	jobIDs := make([]string, 0, len(runs))
	seenJobIDs := make(map[string]struct{}, len(runs))
	for _, run := range runs {
		if run.JobID != nil && *run.JobID != "" {
			if _, ok := seenJobIDs[*run.JobID]; !ok {
				seenJobIDs[*run.JobID] = struct{}{}
				jobIDs = append(jobIDs, *run.JobID)
			}
		}
	}
	jobsByID, err := s.getAIJobsForOwner(r.Context(), jobIDs, r.owner)
	if err != nil {
		return nil, err
	}
	out := make([]object, 0, len(runs))
	for _, run := range runs {
		var job *models.AIAnalysisJob
		if run.JobID != nil && *run.JobID != "" {
			if j, ok := jobsByID[*run.JobID]; ok {
				job = &j
			}
		}
		out = append(out, formatAIScheduleRun(run, job))
	}
	return object{"runs": out}, nil
}
