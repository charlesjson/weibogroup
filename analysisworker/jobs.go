package main

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"
	pb "weibogroup/rpc"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
)

func derefStr(p *string) string {
	if p == nil {
		return ""
	}
	return *p
}

func openGormFromDB(db *sql.DB) (*gorm.DB, error) {
	return workerconfig.OpenGorm(db)
}

func (w *worker) orm() (*gorm.DB, error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.gdb != nil {
		return w.gdb, nil
	}
	if w.db == nil {
		return nil, errors.New("database is not initialized")
	}
	g, err := openGormFromDB(w.db)
	if err != nil {
		return nil, err
	}
	w.gdb = g
	return g, nil
}

type worker struct {
	pb.UnimplementedAnalysisServer
	db       *sql.DB
	gdb      *gorm.DB
	semantic *semanticIndexer
	cfg      environment
	zone     *time.Location
	cache    *redis.Client
	wake     chan struct{}
	mu       sync.Mutex
	rates    map[string]window
	workers  sync.WaitGroup
}
type window struct {
	end   time.Time
	count int
}
type job struct {
	id, owner, account, group, kind, from, to, question, prompt, template, zone, lease string
	version, attempt                                                                   int
	write, unread                                                                      bool
	snapshotCount                                                                      int
}
type failure struct{ code, detail string }

func (e *failure) Error() string { return e.code + ": " + e.detail }
func reject(status int, code, detail string) *pb.SubmitReply {
	return &pb.SubmitReply{StatusCode: int32(status), Code: code, Error: detail}
}
func (c settings) available() *pb.SubmitReply {
	if !c.Enabled {
		return reject(503, "LLM_DISABLED", "LLM analysis is not enabled")
	}
	if c.Profile.APIKey == "" {
		return reject(503, "LLM_PROVIDER_NOT_CONFIGURED", "The selected LLM provider has no API key configured")
	}
	return nil
}
func (w *worker) allow(ctx context.Context, owner string) (bool, error) {
	duration := time.Duration(w.cfg.LLM.Window) * time.Second
	if w.cache != nil {
		key := fmt.Sprintf("weibogroup:auth-limit:%x", sha256.Sum256([]byte("ai-analysis:"+owner)))
		pipe := w.cache.TxPipeline()
		n := pipe.Incr(ctx, key)
		pipe.ExpireNX(ctx, key, duration)
		_, err := pipe.Exec(ctx)
		return n.Val() <= int64(w.cfg.LLM.Requests), err
	}
	w.mu.Lock()
	defer w.mu.Unlock()
	now := time.Now()
	for k, x := range w.rates {
		if !now.Before(x.end) {
			delete(w.rates, k)
		}
	}
	v := w.rates[owner]
	if v.end.IsZero() {
		v.end = now.Add(duration)
	}
	v.count++
	w.rates[owner] = v
	return v.count <= w.cfg.LLM.Requests, nil
}
func (w *worker) Submit(ctx context.Context, r *pb.SubmitRequest) (reply *pb.SubmitReply, err error) {

	defer func() {
		if err != nil {
			err = status.Error(codes.Internal, "Analysis submission failed")
		}
	}()
	if r.OwnerUserId == "" || r.AccountId == "" || r.GroupId == "" || r.Kind != "summary" && r.Kind != "ask" || r.Kind == "ask" && strings.TrimSpace(r.Question) == "" {
		return reject(400, "INVALID_ANALYSIS_REQUEST", "Incomplete analysis request"), nil
	}
	c, err := w.effective(ctx)
	if err != nil {
		return nil, errors.New("cannot read analysis settings")
	}
	if reply := c.available(); reply != nil {
		return reply, nil
	}
	zone := w.zone
	tz := ""
	if r.Kind == "summary" && r.TimeZone != "" {
		tz = r.TimeZone
		zone, err = time.LoadLocation(tz)
		if err != nil {
			return reject(400, "INVALID_DATE", "Invalid time zone"), nil
		}
	}
	from, to := r.From, r.To
	q, overlay, profileID, profileName := "", "", "", ""
	var profileVer *int
	if r.Kind == "summary" {
		overlay = strings.TrimSpace(r.SummaryPrompt)
		profileID = r.PromptProfileId
		profileName = r.PromptProfileName
		if r.PromptProfileVersion != 0 {
			v := int(r.PromptProfileVersion)
			profileVer = &v
		}
	} else {
		q = r.Question
	}
	scope := questionRange(q, to, zone)
	if scope.mode == "approved" {
		from, to = scope.from, scope.to
	}
	lo, hi, invalid := dayRange(from, to, zone)
	if invalid != nil {
		return invalid, nil
	}
	template := "conversation.ask.v1"
	limit := c.MaxMessages
	if r.Kind == "summary" || scope.mode == "approved" && reportQuestion(q) {
		template = "conversation.summary.v1"
		limit = 100000
	}
	gdb, err := w.orm()
	if err != nil {
		return nil, err
	}
	errEarlyReply := errors.New("early reply")
	var early *pb.SubmitReply
	var jobKey string
	err = gdb.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Exec("SELECT pg_advisory_xact_lock(hashtext(?))", "weibogroup:ai-analysis:"+r.OwnerUserId).Error; err != nil {
			return err
		}
		var existing models.AIAnalysisJob
		if r.ScheduleRunId != "" {
			var valid int64
			if err := tx.Table("ai_summary_schedule_runs AS run").
				Joins("JOIN ai_summary_schedules AS s ON s.id = run.schedule_id").
				Where("run.id = ? AND s.owner_user_id = ? AND s.account_id = ? AND s.group_id = ? AND run.summary_date = ?",
					r.ScheduleRunId, r.OwnerUserId, r.AccountId, r.GroupId, r.From).
				Count(&valid).Error; err != nil {
				return err
			}
			if valid == 0 || r.Kind != "summary" || r.From != r.To {
				early = reject(400, "INVALID_ANALYSIS_REQUEST", "Invalid schedule run")
				return errEarlyReply
			}
			err = tx.Model(&models.AIAnalysisJob{}).
				Select("id").
				Where("owner_user_id = ? AND schedule_run_id = ?", r.OwnerUserId, r.ScheduleRunId).
				Take(&existing).Error
		} else {
			dq := tx.Model(&models.AIAnalysisJob{}).
				Select("id").
				Where("owner_user_id = ? AND account_id = ? AND group_id = ? AND from_date = ? AND to_date = ? AND kind = ? AND prompt_template_id = ? AND prompt_template_version = 1 AND allow_send = ? AND unread_snapshot IS NULL AND schedule_run_id IS NULL AND status IN ?",
					r.OwnerUserId, r.AccountId, r.GroupId, r.From, r.To, r.Kind, template, bit(r.AllowSend), []string{"running", "queued"})
			if q == "" {
				dq = dq.Where("question IS NULL")
			} else {
				dq = dq.Where("question = ?", q)
			}
			if overlay == "" {
				dq = dq.Where("summary_prompt IS NULL")
			} else {
				dq = dq.Where("summary_prompt = ?", overlay)
			}
			if profileID == "" {
				dq = dq.Where("prompt_profile_id IS NULL")
			} else {
				dq = dq.Where("prompt_profile_id = ?", profileID)
			}
			if profileVer == nil {
				dq = dq.Where("prompt_profile_version IS NULL")
			} else {
				dq = dq.Where("prompt_profile_version = ?", *profileVer)
			}
			if tz == "" {
				dq = dq.Where("time_zone IS NULL")
			} else {
				dq = dq.Where("time_zone = ?", tz)
			}
			err = dq.Order("created_at DESC, id DESC").Limit(1).Take(&existing).Error
		}
		if err == nil {
			early = &pb.SubmitReply{JobId: existing.ID, Reused: true}
			return errEarlyReply
		}
		if !errors.Is(err, gorm.ErrRecordNotFound) {
			return err
		}
		var active int64
		if err := tx.Model(&models.AIAnalysisJob{}).
			Where("owner_user_id = ? AND status IN ?", r.OwnerUserId, []string{"queued", "running"}).
			Count(&active).Error; err != nil {
			return err
		}
		if int(active) >= c.Queue {
			early = reject(429, "AI_QUEUE_LIMITED", "Too many queued AI analysis jobs; try again later")
			return errEarlyReply
		}
		allowed, err := w.allow(ctx, r.OwnerUserId)
		if err != nil {
			return err
		}
		if !allowed {
			early = reject(429, "AI_RATE_LIMITED", "Too many AI analysis requests; try again later")
			return errEarlyReply
		}
		var owned int64
		if err := tx.Table("groups AS g").
			Joins("JOIN accounts AS a ON a.account_id = g.account_id").
			Where("a.owner_user_id = ? AND g.account_id = ? AND g.group_id = ?", r.OwnerUserId, r.AccountId, r.GroupId).
			Count(&owned).Error; err != nil {
			return err
		}
		if owned == 0 {
			early = reject(404, "GROUP_NOT_FOUND", "The requested group was not found")
			return errEarlyReply
		}
		var count64 int64
		if err := ownedMessageScope(tx, r.OwnerUserId, r.AccountId, r.GroupId, lo, hi).Count(&count64).Error; err != nil {
			return err
		}
		count := int(count64)
		if count == 0 && r.Kind == "summary" {
			early = reject(400, "NO_MESSAGES", "The selected time range contains no messages")
			return errEarlyReply
		}
		jobKey = uuid.NewString()
		now := time.Now().Unix()
		rec := models.AIAnalysisJob{
			ID:                    jobKey,
			OwnerUserID:           r.OwnerUserId,
			AccountID:             r.AccountId,
			GroupID:               r.GroupId,
			FromDate:              r.From,
			ToDate:                r.To,
			Kind:                  r.Kind,
			Question:              nullableStr(q),
			SummaryPrompt:         nullableStr(overlay),
			PromptTemplateID:      template,
			PromptTemplateVersion: 1,
			PromptProfileID:       nullableStr(profileID),
			PromptProfileVersion:  profileVer,
			PromptProfileName:     nullableStr(profileName),
			TimeZone:              nullableStr(tz),
			AllowSend:             bit(r.AllowSend),
			ScheduleRunID:         nullableStr(r.ScheduleRunId),
			MessageCount:          count,
			SampledMessageCount:   min(count, limit),
			Truncated:             bit(count > limit),
			Status:                "queued",
			CreatedAt:             now,
			UpdatedAt:             now,
		}
		return tx.Create(&rec).Error
	})
	if errors.Is(err, errEarlyReply) {
		return early, nil
	}
	if err != nil {
		return nil, err
	}
	select {
	case w.wake <- struct{}{}:
	default:
	}
	return &pb.SubmitReply{JobId: jobKey}, nil
}

func nullableStr(s string) *string {
	if s == "" {
		return nil
	}
	v := s
	return &v
}

const uncertain = "A message send was started and may already have been delivered. Automatic retries are disabled; check the group before submitting another request."

func (w *worker) recover(ctx context.Context) error {
	gdb, err := w.orm()
	if err != nil {
		return err
	}
	return gdb.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		var stale []struct {
			ID             string `gorm:"column:id"`
			WriteStartedAt *int64 `gorm:"column:write_started_at"`
		}
		if err := tx.Model(&models.AIAnalysisJob{}).
			Select("id, write_started_at").
			Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
			Where("status = ? AND updated_at < extract(epoch from now())::int - 300", "running").
			Order("updated_at ASC, id ASC").
			Limit(50).
			Scan(&stale).Error; err != nil {
			return err
		}
		if len(stale) == 0 {
			return nil
		}
		var requeueIDs, uncertainIDs []string
		for _, row := range stale {
			if row.WriteStartedAt == nil {
				requeueIDs = append(requeueIDs, row.ID)
			} else {
				uncertainIDs = append(uncertainIDs, row.ID)
			}
		}
		if len(requeueIDs) > 0 {
			if err := tx.Model(&models.AIAnalysisJob{}).
				Where("id IN ?", requeueIDs).
				Updates(map[string]any{
					"claim_token": nil,
					"status":      "queued",
					"started_at":  nil,
					"updated_at":  models.NowEpochExpr(),
				}).Error; err != nil {
				return err
			}
		}
		if len(uncertainIDs) > 0 {
			if err := tx.Model(&models.AIAnalysisJob{}).
				Where("id IN ?", uncertainIDs).
				Updates(map[string]any{
					"claim_token": nil,
					"status":      "failed",
					"updated_at":  models.NowEpochExpr(),
					"finished_at": models.NowEpochExpr(),
					"error_code":  "AI_WRITE_RESULT_UNCERTAIN",
					"error":       uncertain,
				}).Error; err != nil {
				return err
			}
		}
		return nil
	})
}

func (w *worker) claim(ctx context.Context, limit int) (job, error) {
	var j job
	gdb, err := w.orm()
	if err != nil {
		return j, err
	}
	err = gdb.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Exec("SELECT pg_advisory_xact_lock(hashtext('weibogroup:ai-analysis:global'))").Error; err != nil {
			return err
		}
		var running int64
		if err := tx.Model(&models.AIAnalysisJob{}).
			Where("status = ?", "running").
			Count(&running).Error; err != nil {
			return err
		}
		if int(running) >= limit {
			return sql.ErrNoRows
		}
		var row struct {
			ID                    string  `gorm:"column:id"`
			OwnerUserID           string  `gorm:"column:owner_user_id"`
			AccountID             string  `gorm:"column:account_id"`
			GroupID               string  `gorm:"column:group_id"`
			Kind                  string  `gorm:"column:kind"`
			FromDate              string  `gorm:"column:from_date"`
			ToDate                string  `gorm:"column:to_date"`
			Question              *string `gorm:"column:question"`
			SummaryPrompt         *string `gorm:"column:summary_prompt"`
			PromptTemplateID      string  `gorm:"column:prompt_template_id"`
			PromptTemplateVersion int     `gorm:"column:prompt_template_version"`
			TimeZone              *string `gorm:"column:time_zone"`
			AllowSend             int     `gorm:"column:allow_send"`
			RunAttempts           int     `gorm:"column:run_attempts"`
			UnreadSnapshot        []byte  `gorm:"column:unread_snapshot"`
			MessageCount          int     `gorm:"column:message_count"`
		}
		if err := tx.Model(&models.AIAnalysisJob{}).
			Select("id, owner_user_id, account_id, group_id, kind, from_date, to_date, question, summary_prompt, prompt_template_id, prompt_template_version, time_zone, allow_send, run_attempts, unread_snapshot, message_count").
			Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
			Where("status = ?", "queued").
			Order("created_at ASC, id ASC").
			Limit(1).
			Take(&row).Error; err != nil {
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return sql.ErrNoRows
			}
			return err
		}
		lease := uuid.NewString()
		if err := tx.Model(&models.AIAnalysisJob{}).
			Where("id = ?", row.ID).
			Updates(map[string]any{
				"status":       "running",
				"claim_token":  lease,
				"run_attempts": gorm.Expr("run_attempts + 1"),
				"started_at":   models.NowEpochExpr(),
				"updated_at":   models.NowEpochExpr(),
				"error":        nil,
				"error_code":   nil,
			}).Error; err != nil {
			return err
		}
		j = job{
			id:            row.ID,
			owner:         row.OwnerUserID,
			account:       row.AccountID,
			group:         row.GroupID,
			kind:          row.Kind,
			from:          row.FromDate,
			to:            row.ToDate,
			question:      derefStr(row.Question),
			prompt:        derefStr(row.SummaryPrompt),
			template:      row.PromptTemplateID,
			version:       row.PromptTemplateVersion,
			zone:          derefStr(row.TimeZone),
			write:         row.AllowSend == 1,
			attempt:       row.RunAttempts + 1,
			lease:         lease,
			unread:        len(row.UnreadSnapshot) > 0 && string(row.UnreadSnapshot) != "null",
			snapshotCount: row.MessageCount,
		}
		return nil
	})
	return j, err
}
