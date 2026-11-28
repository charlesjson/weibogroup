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
)

type worker struct {
	pb.UnimplementedAnalysisServer
	db      *sql.DB
	cfg     environment
	zone    *time.Location
	cache   *redis.Client
	wake    chan struct{}
	mu      sync.Mutex
	rates   map[string]window
	workers sync.WaitGroup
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
	var pv any
	if r.Kind == "summary" {
		overlay = strings.TrimSpace(r.SummaryPrompt)
		profileID = r.PromptProfileId
		profileName = r.PromptProfileName
		if r.PromptProfileVersion != 0 {
			pv = r.PromptProfileVersion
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
	tx, err := w.db.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	defer tx.Rollback()
	_, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtext($1))", "weibogroup:ai-analysis:"+r.OwnerUserId)
	if err != nil {
		return nil, err
	}
	args := []any{r.OwnerUserId, r.AccountId, r.GroupId, r.From, r.To, r.Kind, q, overlay, template, profileID, pv, tz, bit(r.AllowSend), r.ScheduleRunId}
	var existing string
	if r.ScheduleRunId != "" {
		var valid bool
		err = tx.QueryRowContext(ctx, `SELECT EXISTS(SELECT 1 FROM ai_summary_schedule_runs run JOIN ai_summary_schedules s ON s.id=run.schedule_id WHERE run.id=$1 AND s.owner_user_id=$2 AND s.account_id=$3 AND s.group_id=$4 AND run.summary_date=$5)`, r.ScheduleRunId, r.OwnerUserId, r.AccountId, r.GroupId, r.From).Scan(&valid)
		if err != nil {
			return nil, err
		}
		if !valid || r.Kind != "summary" || r.From != r.To {
			return reject(400, "INVALID_ANALYSIS_REQUEST", "Invalid schedule run"), nil
		}
		err = tx.QueryRowContext(ctx, "SELECT id FROM ai_analysis_jobs WHERE owner_user_id=$1 AND schedule_run_id=$2", r.OwnerUserId, r.ScheduleRunId).Scan(&existing)
	} else {
		err = tx.QueryRowContext(ctx, `SELECT id FROM ai_analysis_jobs WHERE owner_user_id=$1 AND account_id=$2 AND group_id=$3 AND from_date=$4 AND to_date=$5 AND kind=$6 AND question IS NOT DISTINCT FROM nullif($7,'') AND summary_prompt IS NOT DISTINCT FROM nullif($8,'') AND prompt_template_id=$9 AND prompt_template_version=1 AND prompt_profile_id IS NOT DISTINCT FROM nullif($10,'') AND prompt_profile_version IS NOT DISTINCT FROM $11::int AND time_zone IS NOT DISTINCT FROM nullif($12,'') AND allow_send=$13 AND unread_snapshot IS NULL AND schedule_run_id IS NULL AND status IN ('running','queued') ORDER BY created_at DESC,id DESC LIMIT 1`, args[:13]...).Scan(&existing)
	}
	if err == nil {
		return &pb.SubmitReply{JobId: existing, Reused: true}, nil
	}
	if !errors.Is(err, sql.ErrNoRows) {
		return nil, err
	}
	var active int
	err = tx.QueryRowContext(ctx, "SELECT count(*) FROM ai_analysis_jobs WHERE owner_user_id=$1 AND status IN ('queued','running')", r.OwnerUserId).Scan(&active)
	if err != nil {
		return nil, err
	}
	if active >= c.Queue {
		return reject(429, "AI_QUEUE_LIMITED", "Too many queued AI analysis jobs; try again later"), nil
	}
	allowed, err := w.allow(ctx, r.OwnerUserId)
	if err != nil {
		return nil, err
	}
	if !allowed {
		return reject(429, "AI_RATE_LIMITED", "Too many AI analysis requests; try again later"), nil
	}
	var owned bool
	err = tx.QueryRowContext(ctx, "SELECT EXISTS(SELECT 1 FROM groups g JOIN accounts a USING(account_id) WHERE a.owner_user_id=$1 AND g.account_id=$2 AND g.group_id=$3)", r.OwnerUserId, r.AccountId, r.GroupId).Scan(&owned)
	if err != nil {
		return nil, err
	}
	if !owned {
		return reject(404, "GROUP_NOT_FOUND", "The requested group was not found"), nil
	}
	var count int
	err = tx.QueryRowContext(ctx, "SELECT count(*) FROM messages m WHERE "+messageWhere, r.OwnerUserId, r.AccountId, r.GroupId, lo, hi).Scan(&count)
	if err != nil {
		return nil, err
	}
	if count == 0 && r.Kind == "summary" {
		return reject(400, "NO_MESSAGES", "The selected time range contains no messages"), nil
	}
	key := uuid.NewString()
	args = append(args, key, profileName, count, min(count, limit), bit(count > limit))
	_, err = tx.ExecContext(ctx, `INSERT INTO ai_analysis_jobs(owner_user_id,account_id,group_id,from_date,to_date,kind,question,summary_prompt,prompt_template_id,prompt_template_version,prompt_profile_id,prompt_profile_version,time_zone,allow_send,schedule_run_id,id,prompt_profile_name,message_count,sampled_message_count,truncated,status,created_at,updated_at)
 VALUES ($1,$2,$3,$4,$5,$6,nullif($7,''),nullif($8,''),$9,1,nullif($10,''),$11,nullif($12,''),$13,nullif($14,''),$15,nullif($16,''),$17,$18,$19,'queued',extract(epoch from now())::int,extract(epoch from now())::int)`, args...)
	if err != nil {
		return nil, err
	}
	if err = tx.Commit(); err != nil {
		return nil, err
	}
	select {
	case w.wake <- struct{}{}:
	default:
	}
	return &pb.SubmitReply{JobId: key}, nil
}

const messageWhere = `m.account_id=$2 AND m.group_id=$3 AND m.is_deleted=0 AND EXISTS(SELECT 1 FROM accounts a WHERE a.account_id=m.account_id AND a.owner_user_id=$1) AND ($4::bigint IS NULL OR m.message_time >= $4) AND ($5::bigint IS NULL OR m.message_time <= $5)`
const uncertain = "A message send was started and may already have been delivered. Automatic retries are disabled; check the group before submitting another request."

func (w *worker) recover(ctx context.Context) error {
	_, err := w.db.ExecContext(ctx, `WITH stale AS MATERIALIZED(SELECT id FROM ai_analysis_jobs WHERE status='running' AND updated_at<extract(epoch from now())::int-300 ORDER BY updated_at,id LIMIT 50 FOR UPDATE SKIP LOCKED)
 UPDATE ai_analysis_jobs j SET claim_token=NULL,status=CASE WHEN write_started_at IS NULL THEN 'queued' ELSE 'failed' END,started_at=CASE WHEN write_started_at IS NOT NULL THEN started_at END,updated_at=extract(epoch from now())::int,finished_at=CASE WHEN write_started_at IS NOT NULL THEN extract(epoch from now())::int END,error_code=CASE WHEN write_started_at IS NOT NULL THEN 'AI_WRITE_RESULT_UNCERTAIN' END,error=CASE WHEN write_started_at IS NOT NULL THEN $1::text END FROM stale WHERE stale.id=j.id`, uncertain)
	return err
}
func (w *worker) claim(ctx context.Context, limit int) (job, error) {
	var j job
	tx, err := w.db.BeginTx(ctx, nil)
	if err != nil {
		return j, err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtext('weibogroup:ai-analysis:global'))"); err != nil {
		return j, err
	}
	err = tx.QueryRowContext(ctx, `WITH picked AS (SELECT id FROM ai_analysis_jobs WHERE status='queued' AND (SELECT count(*) FROM ai_analysis_jobs WHERE status='running')<$1 ORDER BY created_at,id LIMIT 1 FOR UPDATE SKIP LOCKED)
 UPDATE ai_analysis_jobs j SET status='running',claim_token=$2,run_attempts=run_attempts+1,started_at=extract(epoch from now())::int,updated_at=extract(epoch from now())::int,error=NULL,error_code=NULL FROM picked WHERE picked.id=j.id RETURNING j.id,owner_user_id,account_id,group_id,kind,from_date,to_date,coalesce(question,''),coalesce(summary_prompt,''),prompt_template_id,prompt_template_version,coalesce(time_zone,''),allow_send=1,run_attempts,claim_token,unread_snapshot IS NOT NULL,message_count`, limit, uuid.NewString()).Scan(&j.id, &j.owner, &j.account, &j.group, &j.kind, &j.from, &j.to, &j.question, &j.prompt, &j.template, &j.version, &j.zone, &j.write, &j.attempt, &j.lease, &j.unread, &j.snapshotCount)
	if err != nil {
		return j, err
	}
	return j, tx.Commit()
}
