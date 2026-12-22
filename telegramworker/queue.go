package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	tgmodels "github.com/go-telegram/bot/models"
	"google.golang.org/grpc"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
)

const (
	targetRefreshTTL        = 24 * time.Hour
	targetRefreshRetryTTL   = time.Hour
	targetRefreshCacheCap   = 4096
	targetRefreshQueueCap   = 64
	pendingEditsCap         = 1024
	staleSweepInterval      = 60 * time.Second
	healthyFallbackPoll     = 2 * time.Second
	disconnectedFallback    = 500 * time.Millisecond
)

var publicationChunkPace = 250 * time.Millisecond

type targetRefreshTask struct {
	tg  *client
	dc  *discordClient
	job job
}

type retryScheduleKey struct {
	platform   string
	table      string
	urgentOnly bool
}

type pendingEditKey struct {
	botID  int
	chatID string
	userID string
}

type pendingEdit struct {
	ruleID    int
	field     string
	expiresAt time.Time
}

type targetRefreshKey struct {
	platform  string
	channelID int
	chatID    string
}

type worker struct {
	analysis  grpc.ClientConnInterface
	db        *gorm.DB
	zone      *time.Location
	publicURL *url.URL

	clientMu       sync.Mutex
	tgClients      map[int]*client
	discordClients map[int]*discordClient

	targetRefreshMu    sync.Mutex
	targetRefreshCache map[targetRefreshKey]time.Time
	targetRefreshCh    chan targetRefreshTask

	staleSweepMu sync.Mutex
	staleSweepAt map[string]time.Time

	retryMu   sync.Mutex
	nextRetry map[retryScheduleKey]time.Time

	pendingMu    sync.Mutex
	pendingEdits map[pendingEditKey]pendingEdit
}

func cachedClient[T any](mu *sync.Mutex, pool *map[int]T, b bot, getBot func(T) bot, getHTTP func(T) *http.Client, makeClient func(bot) T) T {
	mu.Lock()
	defer mu.Unlock()
	if *pool == nil {
		*pool = map[int]T{}
	}
	if existing, ok := (*pool)[b.ID]; ok && getBot(existing) == b {
		return existing
	}
	c := makeClient(b)
	if old, ok := (*pool)[b.ID]; ok {
		getHTTP(old).CloseIdleConnections()
	}
	(*pool)[b.ID] = c
	return c
}

func pruneClientMap[T any](mu *sync.Mutex, pool map[int]T, active map[int]bot, getBot func(T) bot, getHTTP func(T) *http.Client) {
	mu.Lock()
	defer mu.Unlock()
	for id, c := range pool {
		if active == nil {
			getHTTP(c).CloseIdleConnections()
			delete(pool, id)
		} else if b, ok := active[id]; !ok || b != getBot(c) {
			getHTTP(c).CloseIdleConnections()
			delete(pool, id)
		}
	}
}

func (w *worker) telegramClient(b bot) *client {
	return cachedClient(&w.clientMu, &w.tgClients, b, func(c *client) bot { return c.bot }, func(c *client) *http.Client { return c.http }, newClient)
}

func (w *worker) telegramPollClient(b bot) *client {
	base := w.telegramClient(b)
	return newClientWithTransport(b, base.http.Transport, telegramPollTimeout)
}

func (w *worker) startTargetRefresher(ctx context.Context, wg *sync.WaitGroup) {
	ch := make(chan targetRefreshTask, targetRefreshQueueCap)
	w.targetRefreshMu.Lock()
	w.targetRefreshCh = ch
	w.targetRefreshMu.Unlock()
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-ctx.Done():
				return
			case task := <-ch:
				if task.dc != nil {
					w.maybeRefreshDiscordTarget(ctx, task.dc, task.job)
				} else if task.tg != nil {
					w.maybeRefreshTelegramTarget(ctx, task.tg, task.job)
				}
			}
		}
	}()
}

func (w *worker) enqueueTelegramTargetRefresh(c *client, j job) {
	if !w.shouldRefreshTarget("telegram", j.channel, j.chat, time.Now()) {
		return
	}
	w.targetRefreshMu.Lock()
	ch := w.targetRefreshCh
	w.targetRefreshMu.Unlock()
	if ch == nil {
		return
	}
	select {
	case ch <- targetRefreshTask{tg: c, job: j}:
	default:
	}
}

func (w *worker) enqueueDiscordTargetRefresh(dc *discordClient, j job) {
	if !w.shouldRefreshTarget("discord", j.channel, j.chat, time.Now()) {
		return
	}
	w.targetRefreshMu.Lock()
	ch := w.targetRefreshCh
	w.targetRefreshMu.Unlock()
	if ch == nil {
		return
	}
	select {
	case ch <- targetRefreshTask{dc: dc, job: j}:
	default:
	}
}

func (w *worker) recordScheduledRetry(platform, table string, priority int16, retryAt time.Time) {
	if platform == "" {
		platform = "telegram"
	}
	now := time.Now()
	w.retryMu.Lock()
	defer w.retryMu.Unlock()
	if w.nextRetry == nil {
		w.nextRetry = map[retryScheduleKey]time.Time{}
	}
	update := func(k retryScheduleKey) {
		if cur, ok := w.nextRetry[k]; !ok || !cur.After(now) || retryAt.Before(cur) {
			w.nextRetry[k] = retryAt
		}
	}
	update(retryScheduleKey{platform: platform, table: table, urgentOnly: false})
	if priority > 0 {
		update(retryScheduleKey{platform: platform, table: table, urgentOnly: true})
	}
}

func (w *worker) queueWaitDurations(q queue, healthy, disconnected time.Duration, now time.Time) (time.Duration, time.Duration) {
	platform := q.platform
	if platform == "" {
		platform = "telegram"
	}
	k := retryScheduleKey{platform: platform, table: q.table, urgentOnly: q.urgentOnly}
	w.retryMu.Lock()
	retryAt, ok := w.nextRetry[k]
	if ok && !retryAt.After(now) {
		delete(w.nextRetry, k)
		ok = false
	}
	w.retryMu.Unlock()
	if !ok {
		return healthy, disconnected
	}
	remaining := retryAt.Sub(now)
	if remaining < healthy {
		healthy = remaining
	}
	if disconnected > 0 && remaining < disconnected {
		disconnected = remaining
	}
	return healthy, disconnected
}

func (w *worker) discordClient(b bot) *discordClient {
	return cachedClient(&w.clientMu, &w.discordClients, b, func(c *discordClient) bot { return c.bot }, func(c *discordClient) *http.Client { return c.http }, newDiscordClient)
}

func (w *worker) pruneTelegramClients(active map[int]bot) {
	pruneClientMap(&w.clientMu, w.tgClients, active, func(c *client) bot { return c.bot }, func(c *client) *http.Client { return c.http })
}

func (w *worker) pruneDiscordClients(active map[int]bot) {
	pruneClientMap(&w.clientMu, w.discordClients, active, func(c *discordClient) bot { return c.bot }, func(c *discordClient) *http.Client { return c.http })
}

func (w *worker) closeIdleClients() {
	pruneClientMap(&w.clientMu, w.tgClients, nil, func(c *client) bot { return c.bot }, func(c *client) *http.Client { return c.http })
	pruneClientMap(&w.clientMu, w.discordClients, nil, func(c *discordClient) bot { return c.bot }, func(c *discordClient) *http.Client { return c.http })
}

func (w *worker) shouldRefreshTarget(platform string, channelID int, chatID string, now time.Time) bool {
	w.targetRefreshMu.Lock()
	defer w.targetRefreshMu.Unlock()
	if w.targetRefreshCache == nil {
		return true
	}
	last, ok := w.targetRefreshCache[targetRefreshKey{platform: platform, channelID: channelID, chatID: chatID}]
	if !ok {
		return true
	}
	return now.Sub(last) >= targetRefreshTTL
}

func (w *worker) markTargetRefreshed(platform string, channelID int, chatID string, checkedAt time.Time) {
	w.targetRefreshMu.Lock()
	defer w.targetRefreshMu.Unlock()
	if w.targetRefreshCache == nil {
		w.targetRefreshCache = map[targetRefreshKey]time.Time{}
	}
	key := targetRefreshKey{platform: platform, channelID: channelID, chatID: chatID}
	if _, exists := w.targetRefreshCache[key]; !exists && len(w.targetRefreshCache) >= targetRefreshCacheCap {
		now := time.Now()
		for k, ts := range w.targetRefreshCache {
			if now.Sub(ts) >= targetRefreshTTL {
				delete(w.targetRefreshCache, k)
			}
		}
		if len(w.targetRefreshCache) >= targetRefreshCacheCap {
			var oldestKey targetRefreshKey
			var oldestTime time.Time
			first := true
			for k, ts := range w.targetRefreshCache {
				if first || ts.Before(oldestTime) {
					oldestKey = k
					oldestTime = ts
					first = false
				}
			}
			if !first {
				delete(w.targetRefreshCache, oldestKey)
			}
		}
	}
	w.targetRefreshCache[key] = checkedAt
}

func (w *worker) shouldRunStaleSweep(key string, interval time.Duration) bool {
	now := time.Now()
	w.staleSweepMu.Lock()
	defer w.staleSweepMu.Unlock()
	if w.staleSweepAt == nil {
		w.staleSweepAt = map[string]time.Time{}
	}
	if last, ok := w.staleSweepAt[key]; ok && now.Sub(last) < interval {
		return false
	}
	w.staleSweepAt[key] = now
	return true
}

func (w *worker) setPendingEdit(botID int, chatID, userID string, edit pendingEdit) {
	w.pendingMu.Lock()
	defer w.pendingMu.Unlock()
	if w.pendingEdits == nil {
		w.pendingEdits = map[pendingEditKey]pendingEdit{}
	}
	now := time.Now()
	for k, v := range w.pendingEdits {
		if now.After(v.expiresAt) {
			delete(w.pendingEdits, k)
		}
	}
	if edit.expiresAt.IsZero() {
		edit.expiresAt = now.Add(5 * time.Minute)
	}
	key := pendingEditKey{botID: botID, chatID: chatID, userID: userID}
	if _, exists := w.pendingEdits[key]; !exists && len(w.pendingEdits) >= pendingEditsCap {
		var oldestKey pendingEditKey
		var oldestExp time.Time
		first := true
		for k, v := range w.pendingEdits {
			if first || v.expiresAt.Before(oldestExp) {
				oldestKey = k
				oldestExp = v.expiresAt
				first = false
			}
		}
		if !first {
			delete(w.pendingEdits, oldestKey)
		}
	}
	w.pendingEdits[key] = edit
}

func (w *worker) getPendingEdit(botID int, chatID, userID string) (pendingEdit, bool) {
	w.pendingMu.Lock()
	defer w.pendingMu.Unlock()
	if w.pendingEdits == nil {
		return pendingEdit{}, false
	}
	k := pendingEditKey{botID: botID, chatID: chatID, userID: userID}
	e, ok := w.pendingEdits[k]
	if !ok {
		return pendingEdit{}, false
	}
	if time.Now().After(e.expiresAt) {
		delete(w.pendingEdits, k)
		return pendingEdit{}, false
	}
	return e, true
}

func (w *worker) clearPendingEdit(botID int, chatID, userID string) {
	w.pendingMu.Lock()
	defer w.pendingMu.Unlock()
	if w.pendingEdits != nil {
		delete(w.pendingEdits, pendingEditKey{botID: botID, chatID: chatID, userID: userID})
	}
}

type job struct {
	id                                int64
	channel, ruleID, attempts, next   int
	priority                          int16
	createdAt                         int64
	claimStart                        time.Time
	claimDur                          time.Duration
	owner, chat, token, raw, template string
	reply                             int64
	account, group                    string
	aiStatus, aiError, aiKind         string
	aiGroupName, aiFrom, aiTo         string
	aiProfile                         string
}

type queue struct {
	platform    string
	table       string
	limit       int
	publication bool
	urgentOnly  bool
}

func (q queue) model() any {
	if q.publication {
		return &models.AIJobPublication{}
	}
	return &models.PushJob{}
}

var pushesUrgent = queue{platform: "telegram", table: "push_jobs", limit: 50, publication: false, urgentOnly: true}
var pushes = queue{platform: "telegram", table: "push_jobs", limit: 50, publication: false}
var publications = queue{platform: "telegram", table: "ai_job_publications", limit: 20, publication: true}
var discordPushes = queue{platform: "discord", table: "push_jobs", limit: 50, publication: false}

type enabledBotRow struct {
	ID            int    `gorm:"column:id"`
	Owner         string `gorm:"column:owner_user_id"`
	Label         string `gorm:"column:label"`
	Token         string `gorm:"column:bot_token"`
	ApplicationID string `gorm:"column:application_id"`
	Root          string `gorm:"column:root"`
	Locale        string `gorm:"column:locale"`
	ProxyType     string `gorm:"column:proxy_type"`
	Host          string `gorm:"column:proxy_host"`
	Port          int    `gorm:"column:proxy_port"`
	User          string `gorm:"column:proxy_username"`
	Password      string `gorm:"column:proxy_password"`
}

func (r enabledBotRow) toBot(platform string) bot {
	return bot{
		ID:            r.ID,
		Platform:      platform,
		Owner:         r.Owner,
		Label:         r.Label,
		Token:         r.Token,
		ApplicationID: r.ApplicationID,
		Root:          r.Root,
		Locale:        r.Locale,
		ProxyType:     r.ProxyType,
		Host:          r.Host,
		Port:          r.Port,
		User:          r.User,
		Password:      r.Password,
	}
}

func enabledBotsQuery(db *gorm.DB, platform string) *gorm.DB {
	if platform == "discord" {
		return db.Table("discord_configs AS d").
			Select("d.id, d.owner_user_id, d.label, d.bot_token, d.application_id, d.api_base AS root, n.locale, d.proxy_type, d.proxy_host, d.proxy_port, d.proxy_username, d.proxy_password").
			Joins("JOIN notification_channels AS n ON n.platform = ? AND n.channel_config_id = d.id AND n.owner_user_id = d.owner_user_id", "discord").
			Where("d.enabled = 1 AND n.enabled = 1 AND n.deleted_at IS NULL")
	}
	return db.Table("telegram_bots AS b").
		Select("b.id, b.owner_user_id, b.label, b.bot_token, '' AS application_id, b.api_root AS root, n.locale, b.proxy_type, b.proxy_host, b.proxy_port, b.proxy_username, b.proxy_password").
		Joins("JOIN notification_channels AS n ON n.platform = ? AND n.channel_config_id = b.id AND n.owner_user_id = b.owner_user_id", "telegram").
		Where("b.enabled = 1 AND n.enabled = 1 AND n.deleted_at IS NULL")
}

func listEnabledBots(ctx context.Context, db *gorm.DB, platform string) ([]bot, error) {
	orderCol := "b.id ASC"
	if platform == "discord" {
		orderCol = "d.id ASC"
	}
	var rows []enabledBotRow
	if err := enabledBotsQuery(db.WithContext(ctx), platform).Order(orderCol).Scan(&rows).Error; err != nil {
		return nil, err
	}
	out := make([]bot, len(rows))
	for i, r := range rows {
		out[i] = r.toBot(platform)
	}
	return out, nil
}

func findEnabledBot(ctx context.Context, db *gorm.DB, platform string, id int, owner, token string) (bot, bool, error) {
	q := enabledBotsQuery(db.WithContext(ctx), platform)
	if platform == "discord" {
		q = q.Where("d.id = ? AND d.owner_user_id = ?", id, owner)
		if token != "" {
			q = q.Where("d.bot_token = ?", token)
		}
	} else {
		q = q.Where("b.id = ? AND b.owner_user_id = ?", id, owner)
		if token != "" {
			q = q.Where("b.bot_token = ?", token)
		}
	}
	var row enabledBotRow
	res := q.Limit(1).Scan(&row)
	if res.Error != nil {
		return bot{}, false, res.Error
	}
	if res.RowsAffected == 0 {
		return bot{}, false, nil
	}
	return row.toBot(platform), true, nil
}

func (w *worker) writeHeartbeat(ctx context.Context, workerKey, owner, state string, counters params) {
	if w.db == nil {
		return
	}
	data, _ := json.Marshal(counters)
	status, breaker := "unknown", "closed"
	if state == "active" {
		status = "active"
	} else if state == "degraded" {
		status, breaker = state, "open"
	}
	now := time.Now().Unix()
	var pollOK *int64
	if status == "active" {
		pollOK = &now
	}
	hb := models.WorkerHeartbeat{
		WorkerKey:     workerKey,
		Owner:         owner,
		SessionStatus: status,
		BreakerState:  breaker,
		LastBeatAt:    now,
		LastPollOKAt:  pollOK,
		CountersJSON:  string(data),
		UpdatedAt:     now,
	}
	err := w.db.WithContext(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "worker_key"}},
		DoUpdates: clause.Assignments(map[string]any{
			"owner":           hb.Owner,
			"session_status":  hb.SessionStatus,
			"breaker_state":   hb.BreakerState,
			"last_beat_at":    models.NowEpochExpr(),
			"last_poll_ok_at": gorm.Expr("coalesce(excluded.last_poll_ok_at, worker_heartbeats.last_poll_ok_at)"),
			"counters_json":   hb.CountersJSON,
			"updated_at":      models.NowEpochExpr(),
		}),
	}).Create(&hb).Error
	if err != nil && ctx.Err() == nil {
		slog.Warn("Worker heartbeat write failed", "workerKey", workerKey, "error", err)
	}
}

func activeChannelSubquery(db *gorm.DB, platform, outerTable string) *gorm.DB {
	return db.Session(&gorm.Session{NewDB: true}).
		Model(&models.NotificationChannel{}).
		Select("1").
		Where("notification_channels.platform = ? AND notification_channels.channel_config_id = "+outerTable+".channel_config_id AND notification_channels.owner_user_id = "+outerTable+".owner_user_id AND notification_channels.enabled = 1 AND notification_channels.deleted_at IS NULL", platform)
}

func (w *worker) runStaleSweep(ctx context.Context, q queue, platform string) error {
	staleStatus := "cancelled"
	if q.publication {
		staleStatus = "dead"
	}
	activeSub := activeChannelSubquery(w.db, platform, q.table)
	return w.db.WithContext(ctx).Model(q.model()).
		Where("platform = ? AND status = ? AND claimed_at <= extract(epoch from now())::int - 900", platform, "delivering").
		Where("NOT EXISTS (?)", activeSub).
		Updates(map[string]any{
			"status":      staleStatus,
			"claim_token": nil,
			"claimed_at":  nil,
			"updated_at":  models.NowEpochExpr(),
			"last_error":  "notification channel unavailable after delivery timeout",
		}).Error
}

func (w *worker) drain(ctx context.Context, q queue) (int, error) {
	platform := q.platform
	if platform == "" {
		platform = "telegram"
	}

	// Claim only one at a time: a stalled provider cannot exhaust the leases of
	// a batch of jobs that have not yet reached the delivery fence.
	drained := 0
	for i := 0; i < q.limit; i++ {
		if ctx.Err() != nil {
			return drained, ctx.Err()
		}
		j, ok, err := w.claimOne(ctx, q, platform)
		if err != nil {
			return drained, err
		}
		if !ok {
			break
		}
		drained++
		// Stop claiming on shutdown, but allow an acknowledged external send to
		// finish recording its result before the database pool closes.
		deliveryCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
		stop := context.AfterFunc(ctx, func() { time.AfterFunc(60*time.Second, cancel) })
		err = w.deliver(deliveryCtx, q, j)
		stop()
		cancel()
		if err != nil {
			return drained, err
		}
	}
	if !q.urgentOnly && drained < q.limit && ctx.Err() == nil && w.shouldRunStaleSweep(q.table+":"+platform, staleSweepInterval) {
		if err := w.runStaleSweep(ctx, q, platform); err != nil {
			return drained, err
		}
	}
	return drained, nil
}

type claimedPushJobRow struct {
	ID              int64   `gorm:"column:id"`
	OwnerUserID     string  `gorm:"column:owner_user_id"`
	ChannelConfigID int     `gorm:"column:channel_config_id"`
	RuleID          *int    `gorm:"column:rule_id"`
	TargetChat      string  `gorm:"column:target_chat"`
	Attempts        int     `gorm:"column:attempts"`
	Priority        int16   `gorm:"column:priority"`
	AlertJSON       string  `gorm:"column:alert_json"`
	Template        *string `gorm:"column:template"`
	CreatedAt       int64   `gorm:"column:created_at"`
}

func claimPushJobSQL(urgentOnly bool) string {
	priorityClause := ""
	if urgentOnly {
		priorityClause = " AND priority > 0"
	}
	return `WITH candidate AS (
		SELECT id
		FROM push_jobs
		WHERE platform = ?` + priorityClause + `
			AND status IN ('queued', 'failed', 'sending', 'delivering')
			AND EXISTS (
				SELECT 1 FROM notification_channels
				WHERE notification_channels.platform = ?
					AND notification_channels.channel_config_id = push_jobs.channel_config_id
					AND notification_channels.owner_user_id = push_jobs.owner_user_id
					AND notification_channels.enabled = 1
					AND notification_channels.deleted_at IS NULL
			)
			AND (
				(status IN ('queued', 'failed') AND (next_retry_at IS NULL OR next_retry_at <= extract(epoch from now())::int))
				OR (status IN ('sending', 'delivering') AND claimed_at <= extract(epoch from now())::int - 900)
			)
		ORDER BY priority DESC, created_at ASC, id ASC
		LIMIT 1
		FOR UPDATE SKIP LOCKED
	)
	UPDATE push_jobs AS p
	SET status = 'sending',
		claim_token = ?,
		claimed_at = extract(epoch from now())::int
	FROM candidate
	WHERE p.id = candidate.id
	RETURNING p.id, p.owner_user_id, p.channel_config_id, p.rule_id, p.target_chat, p.attempts, p.priority, p.alert_json, p.template, p.created_at`
}

func (w *worker) claimOne(ctx context.Context, q queue, platform string) (job, bool, error) {
	token := uuid.NewString()
	if !q.publication {
		claimStart := time.Now()
		var rows []claimedPushJobRow
		res := w.db.WithContext(ctx).Raw(claimPushJobSQL(q.urgentOnly), platform, platform, token).Scan(&rows)
		claimDur := time.Since(claimStart)
		if res.Error != nil || len(rows) == 0 {
			return job{}, false, res.Error
		}
		pj := rows[0]
		tpl := ""
		if pj.Template != nil {
			tpl = *pj.Template
		}
		ruleID := 0
		if pj.RuleID != nil {
			ruleID = *pj.RuleID
		}
		return job{
			id:         pj.ID,
			owner:      pj.OwnerUserID,
			channel:    pj.ChannelConfigID,
			ruleID:     ruleID,
			chat:       pj.TargetChat,
			token:      token,
			attempts:   pj.Attempts,
			priority:   pj.Priority,
			createdAt:  pj.CreatedAt,
			claimStart: claimStart,
			claimDur:   claimDur,
			raw:        pj.AlertJSON,
			template:   tpl,
		}, true, nil
	}

	var claimed job
	var found bool
	err := w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		// AI job publication claim
		var pub models.AIJobPublication
		activeSub := activeChannelSubquery(tx, platform, "ai_job_publications")
		readySub := tx.Session(&gorm.Session{NewDB: true}).
			Model(&models.AIAnalysisJob{}).
			Select("1").
			Where("ai_analysis_jobs.id = ai_job_publications.job_id AND ai_analysis_jobs.owner_user_id = ai_job_publications.owner_user_id AND ai_analysis_jobs.status IN (?, ?)", "succeeded", "failed")
		res := tx.Model(&models.AIJobPublication{}).
			Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
			Where("platform = ?", platform).
			Where("EXISTS (?)", activeSub).
			Where("EXISTS (?)", readySub).
			Where("(status IN (?, ?) AND (next_retry_at IS NULL OR next_retry_at <= extract(epoch from now())::int)) OR (status IN (?, ?) AND claimed_at <= extract(epoch from now())::int - 900)",
				"queued", "failed", "sending", "delivering").
			Order("created_at ASC, id ASC").
			Limit(1).
			Find(&pub)
		if res.Error != nil || res.RowsAffected == 0 {
			return res.Error
		}
		if err := tx.Model(&models.AIJobPublication{}).Where("id = ?", pub.ID).Updates(map[string]any{
			"status":      "sending",
			"claim_token": token,
			"claimed_at":  models.NowEpochExpr(),
			"attempts":    gorm.Expr("attempts + 1"),
		}).Error; err != nil {
			return err
		}
		var aj struct {
			AccountID         string  `gorm:"column:account_id"`
			GroupID           string  `gorm:"column:group_id"`
			Kind              string  `gorm:"column:kind"`
			FromDate          string  `gorm:"column:from_date"`
			ToDate            string  `gorm:"column:to_date"`
			Status            string  `gorm:"column:status"`
			Content           *string `gorm:"column:content"`
			Error             *string `gorm:"column:error"`
			ErrorCode         *string `gorm:"column:error_code"`
			PromptProfileName *string `gorm:"column:prompt_profile_name"`
			GroupName         string  `gorm:"column:group_name"`
		}
		if err := tx.Table("ai_analysis_jobs AS aj").
			Select("aj.account_id, aj.group_id, aj.kind, aj.from_date, aj.to_date, aj.status, aj.content, aj.error, aj.error_code, aj.prompt_profile_name, coalesce(g.name, '') AS group_name").
			Joins("LEFT JOIN groups AS g ON g.account_id = aj.account_id AND g.group_id = aj.group_id").
			Where("aj.id = ? AND aj.owner_user_id = ?", pub.JobID, pub.OwnerUserID).
			Take(&aj).Error; err != nil {
			return err
		}
		body := ""
		if aj.Status == "succeeded" && aj.Content != nil {
			body = *aj.Content
		}
		errReason := ""
		if aj.Status != "succeeded" {
			if aj.Error != nil && *aj.Error != "" {
				errReason = *aj.Error
			} else if aj.ErrorCode != nil && *aj.ErrorCode != "" {
				errReason = *aj.ErrorCode
			}
		}
		groupName := aj.GroupID
		if strings.TrimSpace(aj.GroupName) != "" {
			groupName = aj.GroupName
		}
		profileName := ""
		if aj.PromptProfileName != nil {
			profileName = strings.TrimSpace(*aj.PromptProfileName)
		}
		var replyID int64
		if pub.ReplyToMessageID != nil {
			replyID, _ = strconv.ParseInt(*pub.ReplyToMessageID, 10, 64)
		}
		claimed = job{
			id:          pub.ID,
			owner:       pub.OwnerUserID,
			channel:     pub.ChannelConfigID,
			chat:        pub.TargetChat,
			token:       token,
			attempts:    pub.Attempts + 1,
			next:        pub.NextChunkIndex,
			reply:       replyID,
			account:     aj.AccountID,
			group:       aj.GroupID,
			raw:         body,
			aiStatus:    aj.Status,
			aiError:     errReason,
			aiKind:      aj.Kind,
			aiGroupName: groupName,
			aiFrom:      aj.FromDate,
			aiTo:        aj.ToDate,
			aiProfile:   profileName,
		}
		found = true
		return nil
	})
	return claimed, found, err
}

func fenceAndLoadBotSQL(q queue, platform string) string {
	tbl := "push_jobs"
	if q.publication || q.table == "ai_job_publications" {
		tbl = "ai_job_publications"
	}
	if platform == "discord" {
		return `WITH fenced AS (
			UPDATE ` + tbl + ` AS q
			SET status = 'delivering',
				updated_at = extract(epoch from now())::int
			WHERE q.id = ?
				AND q.claim_token = ?
				AND q.status = 'sending'
				AND EXISTS (
					SELECT 1 FROM notification_channels AS nc
					WHERE nc.platform = ?
						AND nc.channel_config_id = q.channel_config_id
						AND nc.owner_user_id = q.owner_user_id
						AND nc.enabled = 1
						AND nc.deleted_at IS NULL
				)
			RETURNING q.channel_config_id, q.owner_user_id
		)
		SELECT
			COALESCE(d.id, 0) AS id,
			COALESCE(d.owner_user_id, '') AS owner_user_id,
			COALESCE(d.label, '') AS label,
			COALESCE(d.bot_token, '') AS bot_token,
			COALESCE(d.application_id, '') AS application_id,
			COALESCE(d.api_base, '') AS root,
			COALESCE(n.locale, '') AS locale,
			COALESCE(d.proxy_type, '') AS proxy_type,
			COALESCE(d.proxy_host, '') AS proxy_host,
			COALESCE(d.proxy_port, 0) AS proxy_port,
			COALESCE(d.proxy_username, '') AS proxy_username,
			COALESCE(d.proxy_password, '') AS proxy_password
		FROM fenced AS f
		LEFT JOIN notification_channels AS n
			ON n.platform = 'discord' AND n.channel_config_id = f.channel_config_id AND n.owner_user_id = f.owner_user_id AND n.enabled = 1 AND n.deleted_at IS NULL
		LEFT JOIN discord_configs AS d
			ON d.id = f.channel_config_id AND d.owner_user_id = f.owner_user_id AND d.enabled = 1`
	}
	return `WITH fenced AS (
		UPDATE ` + tbl + ` AS q
		SET status = 'delivering',
			updated_at = extract(epoch from now())::int
		WHERE q.id = ?
			AND q.claim_token = ?
			AND q.status = 'sending'
			AND EXISTS (
				SELECT 1 FROM notification_channels AS nc
				WHERE nc.platform = ?
					AND nc.channel_config_id = q.channel_config_id
					AND nc.owner_user_id = q.owner_user_id
					AND nc.enabled = 1
					AND nc.deleted_at IS NULL
			)
		RETURNING q.channel_config_id, q.owner_user_id
	)
	SELECT
		COALESCE(b.id, 0) AS id,
		COALESCE(b.owner_user_id, '') AS owner_user_id,
		COALESCE(b.label, '') AS label,
		COALESCE(b.bot_token, '') AS bot_token,
		'' AS application_id,
		COALESCE(b.api_root, '') AS root,
		COALESCE(n.locale, '') AS locale,
		COALESCE(b.proxy_type, '') AS proxy_type,
		COALESCE(b.proxy_host, '') AS proxy_host,
		COALESCE(b.proxy_port, 0) AS proxy_port,
		COALESCE(b.proxy_username, '') AS proxy_username,
		COALESCE(b.proxy_password, '') AS proxy_password
	FROM fenced AS f
	LEFT JOIN notification_channels AS n
		ON n.platform = 'telegram' AND n.channel_config_id = f.channel_config_id AND n.owner_user_id = f.owner_user_id AND n.enabled = 1 AND n.deleted_at IS NULL
	LEFT JOIN telegram_bots AS b
		ON b.id = f.channel_config_id AND b.owner_user_id = f.owner_user_id AND b.enabled = 1`
}

func queuedAgeMillis(claimStart time.Time, createdAt int64) int64 {
	if createdAt <= 0 || claimStart.IsZero() {
		return 0
	}
	age := claimStart.Sub(time.Unix(createdAt, 0)).Milliseconds()
	if age < 0 {
		return 0
	}
	return age
}

func pushErrorClass(err error) string {
	if err == nil {
		return ""
	}
	var ae *apiError
	if !errors.As(err, &ae) {
		return "network_or_timeout"
	}
	switch {
	case ae.Code == http.StatusTooManyRequests:
		return "rate_limited"
	case ae.Code == http.StatusBadRequest:
		return "bad_request"
	case ae.Code == http.StatusUnauthorized:
		return "unauthorized"
	case ae.Code == http.StatusForbidden:
		return "forbidden"
	case ae.Code == http.StatusNotFound:
		return "not_found"
	case ae.Code == http.StatusConflict:
		return "conflict"
	case ae.Code >= 500:
		return "http_5xx"
	default:
		return "http_error"
	}
}

func pushErrorCode(err error) int {
	var ae *apiError
	if errors.As(err, &ae) {
		return ae.Code
	}
	return 0
}

func logPushDeliveryTiming(platform string, q queue, j job, claimStart time.Time, fenceDur, renderDur, apiDur, finishDur, totalDeliverDur time.Duration, sendErr error) {
	lane := "general"
	if q.urgentOnly {
		lane = "urgent"
	}
	if sendErr == nil {
		slog.Info("Notification push delivered",
			"job_id", j.id,
			"platform", platform,
			"priority", j.priority,
			"lane", lane,
			"attempts", j.attempts,
			"queued_age_ms", queuedAgeMillis(claimStart, j.createdAt),
			"claim_ms", j.claimDur.Milliseconds(),
			"fence_ms", fenceDur.Milliseconds(),
			"render_ms", renderDur.Milliseconds(),
			"api_ms", apiDur.Milliseconds(),
			"finish_ms", finishDur.Milliseconds(),
			"total_deliver_ms", totalDeliverDur.Milliseconds(),
		)
		return
	}
	slog.Warn("Notification push delivery failed",
		"job_id", j.id,
		"platform", platform,
		"priority", j.priority,
		"lane", lane,
		"attempts", j.attempts,
		"queued_age_ms", queuedAgeMillis(claimStart, j.createdAt),
		"claim_ms", j.claimDur.Milliseconds(),
		"fence_ms", fenceDur.Milliseconds(),
		"render_ms", renderDur.Milliseconds(),
		"api_ms", apiDur.Milliseconds(),
		"finish_ms", finishDur.Milliseconds(),
		"total_deliver_ms", totalDeliverDur.Milliseconds(),
		"error_class", pushErrorClass(sendErr),
		"error_code", pushErrorCode(sendErr),
	)
}

func (w *worker) deliver(ctx context.Context, q queue, j job) error {
	platform := q.platform
	if platform == "" {
		platform = "telegram"
	}
	claimStart := j.claimStart
	if claimStart.IsZero() {
		claimStart = time.Now()
	}
	var b bot
	var proceeded bool
	fenceStart := time.Now()
	err := w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := models.AdvisoryXactLockHashInt(tx, platform, int64(j.channel)); err != nil {
			return err
		}
		var rows []enabledBotRow
		res := tx.WithContext(ctx).Raw(fenceAndLoadBotSQL(q, platform), j.id, j.token, platform).Scan(&rows)
		if res.Error != nil || len(rows) == 0 {
			return res.Error
		}
		b = rows[0].toBot(platform)
		proceeded = true
		return nil
	})
	fenceDur := time.Since(fenceStart)
	if err != nil || !proceeded {
		return err
	}
	if platform == "discord" {
		return w.deliverDiscord(ctx, q, j, b, claimStart, fenceDur)
	}
	c := w.telegramClient(b)
	var sendErr error
	var renderDur, apiDur, totalDeliverDur time.Duration
	if b.Token == "" {
		sendErr = &apiError{404, "bot not found or disabled", 0}
		totalDeliverDur = time.Since(claimStart)
	} else if q.publication {
		body := j.raw
		if j.aiStatus != "succeeded" {
			reason := j.aiError
			if reason == "" {
				reason = localizeText(b.Locale, "telegram.ai.unknownError")
			}
			body = localizeText(b.Locale, "telegram.ai.failedPrefix", "reason", reason)
		} else if strings.TrimSpace(body) == "" {
			body = localizeText(b.Locale, "telegram.ai.emptyResult")
		}
		header := formatAIHeader(b.Locale, j.aiKind, j.aiGroupName, j.aiFrom, j.aiTo, j.aiProfile)
		chunks := publicationChunks(body)
		for i := j.next; i < len(chunks); i++ {
			if i > j.next && len(chunks) > 1 && publicationChunkPace > 0 {
				if !pause(ctx, publicationChunkPace) {
					return ctx.Err()
				}
			}
			text := citationHTML(chunks[i], w.publicURL, j.account, j.group)
			if len(chunks) > 1 {
				text = fmt.Sprintf("<b>%d/%d</b>\n%s", i+1, len(chunks), text)
			}
			if i == 0 && header != "" {
				text = header + "\n\n" + text
			}
			var reply int64
			if i == 0 {
				reply = j.reply
			}
			if sendErr = c.sendHTML(ctx, j.chat, text, reply, nil); sendErr != nil {
				break
			}
			res := w.db.WithContext(ctx).Model(&models.AIJobPublication{}).
				Where("id = ? AND claim_token = ? AND status = ? AND next_chunk_index = ?", j.id, j.token, "delivering", i).
				Updates(map[string]any{
					"next_chunk_index": i + 1,
					"updated_at":       models.NowEpochExpr(),
					"claimed_at":       models.NowEpochExpr(),
				})
			if res.Error != nil || res.RowsAffected == 0 {
				return res.Error
			}
		}
	} else {
		renderStart := time.Now()
		text, meta, renderErr := renderAlertWithLink(j.raw, j.template, b.Locale, w.zone, w.publicURL)
		var buttons [][]tgmodels.InlineKeyboardButton
		if renderErr == nil {
			ruleID := meta.RuleID
			if ruleID <= 0 {
				ruleID = j.ruleID
			}
			if ruleID > 0 {
				buttons = [][]tgmodels.InlineKeyboardButton{{
					button(localizeText(b.Locale, "telegram.alert.btnRule", "id", ruleID), fmt.Sprintf("al:%d:card", ruleID)),
					button(localizeText(b.Locale, "telegram.alert.btnMute"), fmt.Sprintf("al:%d:mute", ruleID)),
				}}
			}
		}
		renderDur = time.Since(renderStart)
		if renderErr != nil {
			sendErr = &apiError{400, renderErr.Error(), 0}
			totalDeliverDur = time.Since(claimStart)
		} else {
			apiStart := time.Now()
			sendErr = c.sendHTML(ctx, j.chat, text, 0, buttons)
			apiEnd := time.Now()
			apiDur = apiEnd.Sub(apiStart)
			totalDeliverDur = apiEnd.Sub(claimStart)
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	finishStart := time.Now()
	applied, err := w.finish(ctx, q, j, sendErr)
	finishDur := time.Since(finishStart)
	if !q.publication {
		logPushDeliveryTiming(platform, q, j, claimStart, fenceDur, renderDur, apiDur, finishDur, totalDeliverDur, sendErr)
	}
	if err == nil && applied && sendErr == nil && !q.publication {
		w.enqueueTelegramTargetRefresh(c, j)
	}
	return err
}

func (w *worker) maybeRefreshTelegramTarget(ctx context.Context, c *client, j job) {
	now := time.Now()
	if !w.shouldRefreshTarget("telegram", j.channel, j.chat, now) {
		return
	}
	var existing models.PushTarget
	err := w.db.WithContext(ctx).Model(&models.PushTarget{}).
		Select("display_name, updated_at").
		Where("platform = ? AND channel_config_id = ? AND chat_id = ? AND owner_user_id = ?", "telegram", j.channel, j.chat, j.owner).
		Take(&existing).Error
	if err == nil && existing.DisplayName != "" && now.Unix()-existing.UpdatedAt < 86400 {
		w.markTargetRefreshed("telegram", j.channel, j.chat, time.Unix(existing.UpdatedAt, 0))
		return
	}
	chat, chatErr := c.getChat(ctx, j.chat)
	if chatErr != nil || chat == nil {
		w.markTargetRefreshed("telegram", j.channel, j.chat, now.Add(-(targetRefreshTTL - targetRefreshRetryTTL)))
		return
	}
	chatType := string(chat.Type)
	if chatType == "private" {
		chatType = "user"
	} else if chatType == "supergroup" {
		chatType = "group"
	}
	username := chat.Username
	if username != "" {
		username = "@" + strings.TrimPrefix(username, "@")
	}
	title := chat.Title
	if title == "" {
		title = strings.TrimSpace(chat.FirstName + " " + chat.LastName)
	}
	if title == "" {
		title = username
	}
	if dbErr := w.db.WithContext(ctx).Model(&models.PushTarget{}).
		Where("platform = ? AND channel_config_id = ? AND chat_id = ? AND owner_user_id = ?", "telegram", j.channel, j.chat, j.owner).
		Updates(map[string]any{
			"chat_type":    chatType,
			"display_name": title,
			"username":     username,
			"updated_at":   models.NowEpochExpr(),
		}).Error; dbErr != nil {
		slog.Warn("Telegram target metadata update failed", "channel", j.channel, "chat", j.chat, "error", dbErr)
		w.markTargetRefreshed("telegram", j.channel, j.chat, now.Add(-(targetRefreshTTL - targetRefreshRetryTTL)))
		return
	}
	w.markTargetRefreshed("telegram", j.channel, j.chat, now)
}

func retryBackoffSeconds(publication bool, priority int16, attempts, code, retryAfter int) int {
	if publication {
		return 30
	}
	if code == 429 {
		if retryAfter > 0 {
			return min(max(retryAfter, 1), 300)
		}
		return min(30*(attempts+1), 300)
	}
	if priority > 0 {
		return min(1<<min(attempts, 9), 300)
	}
	return min(5<<min(attempts, 6), 300)
}

func (w *worker) finish(ctx context.Context, q queue, j job, sendErr error) (bool, error) {
	platform := q.platform
	if platform == "" {
		platform = "telegram"
	}
	state := "sent"
	updates := map[string]any{
		"status":        state,
		"claim_token":   nil,
		"claimed_at":    nil,
		"updated_at":    models.NowEpochExpr(),
		"sent_at":       models.NowEpochExpr(),
		"next_retry_at": nil,
		"last_error":    nil,
	}
	code, delay := 0, 0
	if sendErr != nil {
		var ae *apiError
		retryAfter := 0
		if errors.As(sendErr, &ae) {
			code = ae.Code
			retryAfter = ae.RetryAfter
		}
		state = "failed"
		if code == 400 || code == 401 || code == 403 || code == 404 {
			state = "dead"
		}
		updates = map[string]any{
			"status":        state,
			"claim_token":   nil,
			"claimed_at":    nil,
			"updated_at":    models.NowEpochExpr(),
			"last_error":    truncate(sendErr.Error(), 500),
			"next_retry_at": nil,
		}
		if state == "failed" {
			delay = retryBackoffSeconds(q.publication, j.priority, j.attempts, code, retryAfter)
			if !q.publication {
				updates["attempts"] = gorm.Expr("attempts + 1")
			}
			updates["next_retry_at"] = gorm.Expr("extract(epoch from now())::int + ?", delay)
		}
	}
	// Skip explicit Transaction wrapper when only a single UPDATE is needed.
	if sendErr == nil || q.publication {
		res := w.db.WithContext(ctx).Model(q.model()).
			Where("id = ? AND claim_token = ? AND status = ?", j.id, j.token, "delivering").
			Updates(updates)
		if res.Error != nil {
			return false, res.Error
		}
		applied := res.RowsAffected > 0
		if applied && state == "failed" && delay > 0 {
			w.recordScheduledRetry(platform, q.table, j.priority, time.Now().Add(time.Duration(delay)*time.Second+50*time.Millisecond))
		}
		return applied, nil
	}
	var applied bool
	err := w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		res := tx.Model(q.model()).
			Where("id = ? AND claim_token = ? AND status = ?", j.id, j.token, "delivering").
			Updates(updates)
		if res.Error != nil || res.RowsAffected == 0 {
			return res.Error
		}
		applied = true
		detail := map[string]any{"jobId": j.id}
		if code != 0 {
			detail["errorCode"] = code
		}
		if delay != 0 {
			detail["retryInSec"] = delay
		}
		detailBytes, _ := json.Marshal(detail)
		return tx.Create(&models.ActivityLog{
			OwnerUserID:     j.owner,
			Kind:            "delivery",
			Platform:        platform,
			ChannelConfigID: j.channel,
			ChatID:          j.chat,
			Action:          "push." + state,
			DetailJSON:      string(detailBytes),
			CreatedAt:       time.Now().Unix(),
		}).Error
	})
	if err == nil && applied && state == "failed" && delay > 0 {
		w.recordScheduledRetry(platform, q.table, j.priority, time.Now().Add(time.Duration(delay)*time.Second+50*time.Millisecond))
	}
	return applied, err
}
