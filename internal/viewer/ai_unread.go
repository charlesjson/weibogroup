package viewer

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/url"
	"regexp"
	"slices"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
)

const historicalSummaryMessageLimit = 100000

var (
	aiCitationPattern   = regexp.MustCompile(`\[([0-9]+(?:[，,\s|｜]+[0-9]+)*)\]`)
	aiCitationIDPattern = regexp.MustCompile(`[0-9]+`)
)

func checkAIJobQueueCapacity(db *gorm.DB, owner string, maxQueued int) error {
	var activeCount int64
	if err := db.Model(&models.AIAnalysisJob{}).
		Where(&models.AIAnalysisJob{OwnerUserID: owner}).
		Clauses(clause.IN{Column: clause.Column{Name: "status"}, Values: []any{"queued", "running"}}).
		Count(&activeCount).Error; err != nil {
		return err
	}
	if int(activeCount) >= maxQueued {
		return apiError{429, "AI_QUEUE_LIMITED", "Too many queued AI analysis jobs; try again later"}
	}
	return nil
}

func (s *Server) createUnreadSummary(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	groupID := r.PathValue("groupId")
	headLimit := (historicalSummaryMessageLimit + 1) / 2
	tailLimit := historicalSummaryMessageLimit / 2

	db := s.gdb(r.Context())
	var ids []string
	var total int
	var earliest, latest sql.NullInt64
	var groupMissing bool
	err := db.Transaction(func(tx *gorm.DB) error {
		if _, ok, err := findOwnedGroup(tx, r.owner, accountID, groupID); err != nil {
			return err
		} else if !ok {
			groupMissing = true
			return nil
		}
		var rp models.GroupReadPosition
		hasReadPos := false
		if err := tx.Where(&models.GroupReadPosition{
			OwnerUserID: r.owner,
			AccountID:   accountID,
			GroupID:     groupID,
		}).Take(&rp).Error; err == nil {
			hasReadPos = true
		} else if !isNotFound(err) {
			return err
		}

		filterCfg := s.loadMessageFilterConfig(r.Context(), r.owner)
		baseUnread := func() *gorm.DB {
			q := tx.Session(&gorm.Session{NewDB: true}).Model(&models.Message{}).
				Where(&models.Message{AccountID: accountID, GroupID: groupID}).
				Clauses(clause.Eq{Column: clause.Column{Name: "is_deleted"}, Value: 0})
			q = applyMessageFilterToGorm(q, filterCfg, "messages")
			if hasReadPos {
				idExpr := models.MessageIDOrderFor("message_id")
				q = q.Where("COALESCE(message_time, 0) >= ? AND (COALESCE(message_time, 0), "+idExpr+", message_id) > (?, ?, ?)",
					rp.MessageTime, rp.MessageTime, models.MessageIDOrderKey(rp.MessageID), rp.MessageID)
			}
			return q
		}
		ascOrder := "COALESCE(message_time, 0) ASC, " + models.MessageIDOrderFor("message_id") + " ASC, message_id ASC"
		descOrder := "COALESCE(message_time, 0) DESC, " + models.MessageIDOrderFor("message_id") + " DESC, message_id DESC"

		var head []models.Message
		if err := baseUnread().Select("message_id", "message_time").Order(ascOrder).Limit(historicalSummaryMessageLimit + 1).Find(&head).Error; err != nil {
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
		var tail []models.Message
		if tailLimit > 0 {
			if err := baseUnread().Select("message_id", "message_time").Order(descOrder).Limit(tailLimit).Find(&tail).Error; err != nil {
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

	if err := checkAIJobQueueCapacity(db, r.owner, s.cfg.LLM.MaxQueuedJobsPerUser); err != nil {
		return nil, err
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

	var jobRes models.AIAnalysisJob
	var reused bool
	err = s.txGorm(r.Context(), func(tx *gorm.DB) error {
		if err := advisoryXactLock(tx, fmt.Sprintf("weibogroup:ai-analysis:%s", r.owner)); err != nil {
			return err
		}
		tz := s.cfg.Timezone
		err := tx.Where(&models.AIAnalysisJob{
			OwnerUserID:           r.owner,
			AccountID:             accountID,
			GroupID:               groupID,
			FromDate:              fromDate,
			ToDate:                toDate,
			Kind:                  "summary",
			PromptTemplateID:      "conversation.summary.v1",
			PromptTemplateVersion: 1,
			TimeZone:              &tz,
		}).Clauses(
			clause.Eq{Column: clause.Column{Name: "question"}, Value: nil},
			clause.Eq{Column: clause.Column{Name: "summary_prompt"}, Value: nil},
			clause.Eq{Column: clause.Column{Name: "prompt_profile_id"}, Value: nil},
			clause.Eq{Column: clause.Column{Name: "prompt_profile_version"}, Value: nil},
			clause.Eq{Column: clause.Column{Name: "allow_send"}, Value: 0},
			clause.Eq{Column: clause.Column{Name: "schedule_run_id"}, Value: nil},
			clause.IN{Column: clause.Column{Name: "status"}, Values: []any{"queued", "running"}},
			clause.OrderBy{Columns: []clause.OrderByColumn{
				{Column: clause.Column{Name: "created_at"}, Desc: true},
				{Column: clause.Column{Name: "id"}, Desc: true},
			}},
		).Where("unread_snapshot = ?::jsonb", string(snapshotJSON)).Take(&jobRes).Error
		if err == nil {
			reused = true
			return nil
		}
		if !isNotFound(err) {
			return err
		}

		if err := checkAIJobQueueCapacity(tx, r.owner, s.cfg.LLM.MaxQueuedJobsPerUser); err != nil {
			return err
		}

		now := time.Now().Unix()
		rec := models.AIAnalysisJob{
			ID:                    uuid.NewString(),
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
		if err := tx.Create(&rec).Error; err != nil {
			return err
		}
		jobRes = rec
		return nil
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
	var j models.AIAnalysisJob
	err := s.gdb(r.Context()).
		Where(&models.AIAnalysisJob{ID: id, OwnerUserID: r.owner}).
		Clauses(clause.Neq{Column: clause.Column{Name: "unread_snapshot"}, Value: nil}).
		Take(&j).Error
	if isNotFound(err) {
		return nil, apiError{404, "AI_ANALYSIS_JOB_NOT_FOUND", "Unread summary not found"}
	}
	if err != nil {
		return nil, err
	}
	out := publicAIAnalysisJob(j, nil)
	if j.Status == "succeeded" && j.Content != nil && *j.Content != "" {
		if citations := extractCitations(*j.Content, s.cfg.PublicBaseURL, j.AccountID, j.GroupID); len(citations) > 0 {
			out["citations"] = citations
		}
	}
	return out, nil
}
