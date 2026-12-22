package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"math"
	"os"
	"os/signal"
	"runtime"
	"strconv"
	"sync"
	"syscall"
	"time"
	_ "time/tzdata"

	"github.com/lib/pq"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/archive"
	"weibogroup/internal/models"
	"weibogroup/internal/pgnotify"
	"weibogroup/internal/workerconfig"
)

const (
	backfillStateKey           = "default"
	backfillPageSize           = 2000
	backfillWindowLookbackSec  = 3600
	backfillWindowOverlapSec   = 600
	backfillInitialDelay       = 10 * time.Second
	backfillChunkDelay         = 1 * time.Second
	backfillRecentCheckSpacing = 30
	pruneInitialDelay          = 30 * time.Second
)

type backfillKey struct {
	AccountID string `gorm:"column:account_id"`
	GroupID   string `gorm:"column:group_id"`
	MessageID string `gorm:"column:message_id"`
}

type recentScanResult struct {
	Missing       []backfillKey
	ScannedCount  int
	MaxInsertedAt int64
}

type historicalScanResult struct {
	Missing      []backfillKey
	ScannedCount int
	LastKey      *backfillKey
}

type backfillStore interface {
	LoadState(ctx context.Context, key string) (models.MatcherBackfillState, error)
	SaveState(ctx context.Context, st models.MatcherBackfillState) error
	ScanRecentWindow(ctx context.Context, windowStart int64, limit int) (recentScanResult, error)
	ScanHistoricalChunk(ctx context.Context, cursor *backfillKey, limit int) (historicalScanResult, error)
	InsertMissingEvents(ctx context.Context, missing []backfillKey) (bool, error)
}

type gormBackfillStore struct {
	gdb *gorm.DB
}

func (s *gormBackfillStore) LoadState(ctx context.Context, key string) (models.MatcherBackfillState, error) {
	var st models.MatcherBackfillState
	err := s.gdb.WithContext(ctx).Where("state_key = ?", key).Take(&st).Error
	if models.IsNotFound(err) {
		st = models.MatcherBackfillState{
			StateKey:      key,
			FullSweepDone: false,
			CursorID:      0,
			UpdatedAt:     time.Now().Unix(),
		}
		if err := s.gdb.WithContext(ctx).
			Clauses(clause.OnConflict{Columns: []clause.Column{{Name: "state_key"}}, DoNothing: true}).
			Create(&st).Error; err != nil {
			return models.MatcherBackfillState{}, err
		}
		if err := s.gdb.WithContext(ctx).Where("state_key = ?", key).Take(&st).Error; err != nil {
			return models.MatcherBackfillState{}, err
		}
		return st, nil
	}
	return st, err
}

func (s *gormBackfillStore) SaveState(ctx context.Context, st models.MatcherBackfillState) error {
	return s.gdb.WithContext(ctx).
		Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "state_key"}},
			DoUpdates: clause.AssignmentColumns([]string{
				"full_sweep_done",
				"full_sweep_done_at",
				"cursor_account_id",
				"cursor_group_id",
				"cursor_message_id",
				"cursor_id",
				"last_window_at",
				"updated_at",
			}),
		}).
		Create(&st).Error
}

const recentWindowScanSQL = `
WITH recent AS MATERIALIZED (
	SELECT m.account_id, m.group_id, m.message_id, m.is_deleted, m.inserted_at
	FROM messages AS m
	WHERE m.alert_eligible = 1
	  AND m.inserted_at >= ?
	ORDER BY m.inserted_at ASC
	LIMIT ?
), missing AS (
	SELECT r.account_id, r.group_id, r.message_id, true AS is_missing, 0 AS scanned_count, 0::bigint AS max_inserted_at
	FROM recent AS r
	WHERE r.is_deleted = 0
	  AND NOT EXISTS (
	      SELECT 1 FROM alert_events AS a
	      WHERE a.account_id = r.account_id
	        AND a.group_id = r.group_id
	        AND a.message_id = r.message_id
	  )
), summary AS (
	SELECT '' AS account_id, '' AS group_id, '' AS message_id, false AS is_missing,
	       count(*)::int AS scanned_count,
	       coalesce(max(inserted_at), 0)::bigint AS max_inserted_at
	FROM recent
)
SELECT account_id, group_id, message_id, is_missing, scanned_count, max_inserted_at FROM missing
UNION ALL
SELECT account_id, group_id, message_id, is_missing, scanned_count, max_inserted_at FROM summary`

func (s *gormBackfillStore) ScanRecentWindow(ctx context.Context, windowStart int64, limit int) (recentScanResult, error) {
	var rows []struct {
		AccountID     string `gorm:"column:account_id"`
		GroupID       string `gorm:"column:group_id"`
		MessageID     string `gorm:"column:message_id"`
		IsMissing     bool   `gorm:"column:is_missing"`
		ScannedCount  int    `gorm:"column:scanned_count"`
		MaxInsertedAt int64  `gorm:"column:max_inserted_at"`
	}
	if err := s.gdb.WithContext(ctx).Raw(recentWindowScanSQL, windowStart, limit).Scan(&rows).Error; err != nil {
		return recentScanResult{}, err
	}
	var res recentScanResult
	for _, row := range rows {
		if row.IsMissing {
			res.Missing = append(res.Missing, backfillKey{
				AccountID: row.AccountID,
				GroupID:   row.GroupID,
				MessageID: row.MessageID,
			})
		} else {
			res.ScannedCount = row.ScannedCount
			res.MaxInsertedAt = row.MaxInsertedAt
		}
	}
	return res, nil
}

const historicalChunkScanInitialSQL = `
WITH page AS MATERIALIZED (
	SELECT m.account_id, m.group_id, m.message_id, m.alert_eligible, m.is_deleted
	FROM messages AS m
	ORDER BY m.account_id ASC, m.group_id ASC, m.message_id ASC
	LIMIT ?
), missing AS (
	SELECT p.account_id, p.group_id, p.message_id, true AS is_missing, 0 AS scanned_count
	FROM page AS p
	WHERE p.alert_eligible = 1
	  AND p.is_deleted = 0
	  AND NOT EXISTS (
	      SELECT 1 FROM alert_events AS a
	      WHERE a.account_id = p.account_id
	        AND a.group_id = p.group_id
	        AND a.message_id = p.message_id
	  )
), boundary AS (
	SELECT p.account_id, p.group_id, p.message_id, false AS is_missing,
	       (SELECT count(*)::int FROM page) AS scanned_count
	FROM page AS p
	ORDER BY p.account_id DESC, p.group_id DESC, p.message_id DESC
	LIMIT 1
)
SELECT account_id, group_id, message_id, is_missing, scanned_count FROM missing
UNION ALL
SELECT account_id, group_id, message_id, is_missing, scanned_count FROM boundary`

const historicalChunkScanAfterSQL = `
WITH page AS MATERIALIZED (
	SELECT m.account_id, m.group_id, m.message_id, m.alert_eligible, m.is_deleted
	FROM messages AS m
	WHERE (m.account_id, m.group_id, m.message_id) > (?, ?, ?)
	ORDER BY m.account_id ASC, m.group_id ASC, m.message_id ASC
	LIMIT ?
), missing AS (
	SELECT p.account_id, p.group_id, p.message_id, true AS is_missing, 0 AS scanned_count
	FROM page AS p
	WHERE p.alert_eligible = 1
	  AND p.is_deleted = 0
	  AND NOT EXISTS (
	      SELECT 1 FROM alert_events AS a
	      WHERE a.account_id = p.account_id
	        AND a.group_id = p.group_id
	        AND a.message_id = p.message_id
	  )
), boundary AS (
	SELECT p.account_id, p.group_id, p.message_id, false AS is_missing,
	       (SELECT count(*)::int FROM page) AS scanned_count
	FROM page AS p
	ORDER BY p.account_id DESC, p.group_id DESC, p.message_id DESC
	LIMIT 1
)
SELECT account_id, group_id, message_id, is_missing, scanned_count FROM missing
UNION ALL
SELECT account_id, group_id, message_id, is_missing, scanned_count FROM boundary`

func (s *gormBackfillStore) ScanHistoricalChunk(ctx context.Context, cursor *backfillKey, limit int) (historicalScanResult, error) {
	var rows []struct {
		AccountID    string `gorm:"column:account_id"`
		GroupID      string `gorm:"column:group_id"`
		MessageID    string `gorm:"column:message_id"`
		IsMissing    bool   `gorm:"column:is_missing"`
		ScannedCount int    `gorm:"column:scanned_count"`
	}
	var err error
	if cursor == nil {
		err = s.gdb.WithContext(ctx).Raw(historicalChunkScanInitialSQL, limit).Scan(&rows).Error
	} else {
		err = s.gdb.WithContext(ctx).Raw(historicalChunkScanAfterSQL, cursor.AccountID, cursor.GroupID, cursor.MessageID, limit).Scan(&rows).Error
	}
	if err != nil {
		return historicalScanResult{}, err
	}
	var res historicalScanResult
	for _, row := range rows {
		if row.IsMissing {
			res.Missing = append(res.Missing, backfillKey{
				AccountID: row.AccountID,
				GroupID:   row.GroupID,
				MessageID: row.MessageID,
			})
		} else {
			res.ScannedCount = row.ScannedCount
			res.LastKey = &backfillKey{
				AccountID: row.AccountID,
				GroupID:   row.GroupID,
				MessageID: row.MessageID,
			}
		}
	}
	return res, nil
}

func (s *gormBackfillStore) InsertMissingEvents(ctx context.Context, missing []backfillKey) (bool, error) {
	if len(missing) == 0 {
		return false, nil
	}
	inserted := false
	for i := 0; i < len(missing); i += 500 {
		chunk := missing[i:min(i+500, len(missing))]
		tuples := make([][]any, len(chunk))
		for j, k := range chunk {
			tuples[j] = []any{k.AccountID, k.GroupID, k.MessageID}
		}
		var rows []struct {
			AccountID   string  `gorm:"column:account_id"`
			GroupID     string  `gorm:"column:group_id"`
			MessageID   string  `gorm:"column:message_id"`
			Source      string  `gorm:"column:source"`
			Content     *string `gorm:"column:content"`
			SenderUID   *string `gorm:"column:sender_uid"`
			SenderName  *string `gorm:"column:sender_name"`
			MessageTime *int64  `gorm:"column:message_time"`
			GroupName   *string `gorm:"column:group_name"`
			InsertedAt  int64   `gorm:"column:inserted_at"`
		}
		if err := s.gdb.WithContext(ctx).Table("messages AS m").
			Select("m.account_id, m.group_id, m.message_id, m.source, m.content, m.sender_uid, coalesce(m.sender_name, u.screen_name) AS sender_name, m.message_time, g.name AS group_name, m.inserted_at").
			Joins("LEFT JOIN groups AS g ON g.account_id = m.account_id AND g.group_id = m.group_id").
			Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
			Where("(m.account_id, m.group_id, m.message_id) IN ? AND m.is_deleted=0 AND m.alert_eligible=1", tuples).
			Scan(&rows).Error; err != nil {
			return inserted, err
		}
		if len(rows) == 0 {
			continue
		}
		events := make([]models.AlertEvent, 0, len(rows))
		for _, r := range rows {
			payloadBytes, err := json.Marshal(alertPayloadJSON{
				Content:     r.Content,
				SenderUID:   r.SenderUID,
				SenderName:  r.SenderName,
				MessageTime: r.MessageTime,
				GroupName:   r.GroupName,
			})
			if err != nil {
				return inserted, err
			}
			events = append(events, models.AlertEvent{
				AccountID:   r.AccountID,
				GroupID:     r.GroupID,
				MessageID:   r.MessageID,
				Source:      r.Source,
				PayloadJSON: string(payloadBytes),
				Status:      "pending",
				Priority:    models.PriorityBackfill,
				CreatedAt:   r.InsertedAt,
			})
		}
		res := s.gdb.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).CreateInBatches(&events, 250)
		if res.Error != nil {
			return inserted, res.Error
		}
		if res.RowsAffected > 0 {
			inserted = true
		}
	}
	if inserted {
		pgnotify.Notify(ctx, s.gdb, pgnotify.ChannelAlertEvents)
	}
	return inserted, nil
}

type alertPayloadJSON struct {
	Content     *string `json:"content"`
	SenderUID   *string `json:"senderUid"`
	SenderName  *string `json:"senderName"`
	MessageTime *int64  `json:"messageTime"`
	GroupName   *string `json:"groupName"`
}

func computeBackfillWindowStart(st models.MatcherBackfillState, nowSec int64) int64 {
	floor := nowSec - backfillWindowLookbackSec
	if st.LastWindowAt == nil || *st.LastWindowAt <= 0 {
		return floor
	}
	candidate := *st.LastWindowAt - backfillWindowOverlapSec
	if candidate > nowSec {
		candidate = nowSec - backfillWindowOverlapSec
	}
	if candidate < floor {
		return floor
	}
	return candidate
}

type backfillRunner struct {
	store             backfillStore
	pageSize          int
	nowFn             func() time.Time
	loaded            bool
	state             models.MatcherBackfillState
	lastRecentCheckAt int64
	recentPageStart   int64
}

func newBackfillRunner(store backfillStore, pageSize int) *backfillRunner {
	if pageSize <= 0 {
		pageSize = backfillPageSize
	}
	return &backfillRunner{
		store:    store,
		pageSize: pageSize,
		nowFn:    time.Now,
	}
}

func (r *backfillRunner) nowUnix() int64 {
	if r.nowFn != nil {
		return r.nowFn().Unix()
	}
	return time.Now().Unix()
}

func (r *backfillRunner) currentCursor() *backfillKey {
	if r.state.CursorAccountID == "" && r.state.CursorGroupID == "" && r.state.CursorMessageID == "" {
		return nil
	}
	return &backfillKey{
		AccountID: r.state.CursorAccountID,
		GroupID:   r.state.CursorGroupID,
		MessageID: r.state.CursorMessageID,
	}
}

func (r *backfillRunner) step(ctx context.Context) (bool, error) {
	if !r.loaded {
		st, err := r.store.LoadState(ctx, backfillStateKey)
		if err != nil {
			return false, err
		}
		r.state = st
		r.loaded = true
	}
	nowSec := r.nowUnix()

	if r.state.FullSweepDone {
		windowStart := r.recentPageStart
		if windowStart <= 0 {
			windowStart = computeBackfillWindowStart(r.state, nowSec)
		}
		scan, err := r.store.ScanRecentWindow(ctx, windowStart, r.pageSize)
		if err != nil {
			return false, err
		}
		if len(scan.Missing) > 0 {
			if _, err := r.store.InsertMissingEvents(ctx, scan.Missing); err != nil {
				return false, err
			}
		}
		hasMore := false
		nextWindow := nowSec
		if scan.ScannedCount >= r.pageSize && scan.MaxInsertedAt > windowStart && scan.MaxInsertedAt < nowSec {
			r.recentPageStart = scan.MaxInsertedAt
			nextWindow = scan.MaxInsertedAt
			hasMore = true
		} else {
			r.recentPageStart = 0
		}
		r.state.LastWindowAt = &nextWindow
		r.state.UpdatedAt = nowSec
		if err := r.store.SaveState(ctx, r.state); err != nil {
			return hasMore, err
		}
		return hasMore, nil
	}

	// Historical sweep not yet finished: always check the recent live window first
	// (throttled to every 30s) so recent messages are never delayed behind historical chunks.
	if r.lastRecentCheckAt == 0 || nowSec-r.lastRecentCheckAt >= backfillRecentCheckSpacing {
		windowStart := computeBackfillWindowStart(r.state, nowSec)
		recent, err := r.store.ScanRecentWindow(ctx, windowStart, r.pageSize)
		if err != nil {
			return false, err
		}
		if len(recent.Missing) > 0 {
			if _, err := r.store.InsertMissingEvents(ctx, recent.Missing); err != nil {
				return false, err
			}
		}
		r.lastRecentCheckAt = nowSec
		w := nowSec
		r.state.LastWindowAt = &w
	}

	chunk, err := r.store.ScanHistoricalChunk(ctx, r.currentCursor(), r.pageSize)
	if err != nil {
		return false, err
	}
	if len(chunk.Missing) > 0 {
		if _, err := r.store.InsertMissingEvents(ctx, chunk.Missing); err != nil {
			return false, err
		}
	}
	r.state.CursorID += int64(chunk.ScannedCount)
	r.state.UpdatedAt = nowSec

	if chunk.ScannedCount < r.pageSize || chunk.LastKey == nil {
		r.state.FullSweepDone = true
		doneAt := nowSec
		r.state.FullSweepDoneAt = &doneAt
		r.state.CursorAccountID = ""
		r.state.CursorGroupID = ""
		r.state.CursorMessageID = ""
		if err := r.store.SaveState(ctx, r.state); err != nil {
			return false, err
		}
		slog.Info("matcher historical backfill complete", "scanned_rows", r.state.CursorID)
		return false, nil
	}

	r.state.CursorAccountID = chunk.LastKey.AccountID
	r.state.CursorGroupID = chunk.LastKey.GroupID
	r.state.CursorMessageID = chunk.LastKey.MessageID
	if err := r.store.SaveState(ctx, r.state); err != nil {
		return true, err
	}
	return true, nil
}

func backfill(gdb *gorm.DB) func(context.Context) error {
	step := backfillStep(gdb)
	return func(ctx context.Context) error {
		for {
			more, err := step(ctx)
			if err != nil || !more {
				return err
			}
		}
	}
}

func backfillStep(gdb *gorm.DB) func(context.Context) (bool, error) {
	runner := newBackfillRunner(&gormBackfillStore{gdb: gdb}, backfillPageSize)
	return runner.step
}

func periodicBackfill(ctx context.Context, initialDelay, chunkDelay, minInterval, maxInterval time.Duration, step func(context.Context) (bool, error)) {
	if initialDelay > 0 {
		timer := time.NewTimer(initialDelay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
	delay := minInterval
	for ctx.Err() == nil {
		more, err := step(ctx)
		if err != nil && ctx.Err() == nil {
			logFailure("backfill", 0, err)
			delay = minInterval
		} else if more {
			if chunkDelay > 0 {
				delay = chunkDelay
			} else {
				delay = minInterval
			}
		} else {
			delay = min(delay*2, maxInterval)
		}
		timer := time.NewTimer(delay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
}

func logFailure(task string, id int, err error) {
	// SQL error detail can contain the offending row (including message text).
	var pg *pq.Error
	code := "connection_or_query_error"
	if errors.As(err, &pg) {
		code = string(pg.Code)
	}
	slog.Error("matcher operation failed", "task", task, "eventId", id, "errorCode", code)
}

func periodic(ctx context.Context, name string, interval time.Duration, run func(context.Context) error) {
	periodicWithDelay(ctx, name, 0, interval, run)
}

func periodicWithDelay(ctx context.Context, name string, initialDelay, interval time.Duration, run func(context.Context) error) {
	if initialDelay > 0 {
		timer := time.NewTimer(initialDelay)
		select {
		case <-ctx.Done():
			timer.Stop()
			return
		case <-timer.C:
		}
	}
	ticker := time.NewTicker(interval)
	defer ticker.Stop()
	for ctx.Err() == nil {
		if err := run(ctx); err != nil && ctx.Err() == nil {
			logFailure(name, 0, err)
		}
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
		}
	}
}

func reconcileInterval() time.Duration {
	ms, err := strconv.ParseFloat(os.Getenv("MATCHER_RECONCILE_INTERVAL_MS"), 64)
	if err != nil || math.IsNaN(ms) || math.IsInf(ms, 0) {
		return 15 * time.Minute
	}
	return time.Duration(max(60000, min(ms, 2147483647))) * time.Millisecond
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if err := workerconfig.Wait(ctx, "WEIBOGROUP_LAZYCAT_MATCHER"); err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
	cfg, err := workerconfig.Load("WEIBOGROUP_LAZYCAT_MATCHER")
	if err != nil {
		return err
	}
	zone, err := time.LoadLocation(cfg.Timezone)
	if err != nil {
		return errors.New("invalid matcher timezone")
	}
	opened, err := archive.Open(ctx, cfg.DatabaseURL, "matcher", func(err error) { logFailure("database migration", 0, err) })
	if err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
	defer opened.SQL.Close()
	gdb := opened.ORM
	var tasks sync.WaitGroup
	tasks.Add(2)
	go func() {
		defer tasks.Done()
		periodicBackfill(ctx, backfillInitialDelay, backfillChunkDelay, 5*time.Second, 60*time.Second, backfillStep(gdb))
	}()
	go func() {
		defer tasks.Done()
		periodicWithDelay(ctx, "prune", pruneInitialDelay, reconcileInterval(), func(ctx context.Context) error {
			return gdb.WithContext(ctx).Where("created_at < ?", time.Now().Unix()-90*86400).Delete(&models.ActivityLog{}).Error
		})
	}()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	regex := newRegexEngine()
	defer regex.close()
	wakeAlerts, alertsConnected, closeAlertListener := pgnotify.ListenWithStatus(ctx, cfg.DatabaseURL, "matcher", pgnotify.ChannelAlertEvents)
	defer closeAlertListener()
	wakeRules, closeRuleListener := pgnotify.Listen(ctx, cfg.DatabaseURL, "matcher-rules", pgnotify.ChannelMonitorRules)
	defer closeRuleListener()
	w := worker{
		db:    gdb,
		zone:  zone,
		regex: regex,
		rules: newRuleCache(defaultRuleCacheTTL, wakeRules),
	}
	slog.Info("matcher starting")
	for ctx.Err() == nil {
		more, err := w.tick(ctx)
		if err != nil && ctx.Err() == nil {
			logFailure("match", 0, err)
		}
		if more && err == nil {
			continue
		}
		if !pgnotify.WaitOrNotifyAdaptive(ctx, wakeAlerts, alertsConnected, 5*time.Second, 500*time.Millisecond) {
			break
		}
	}
	tasks.Wait()
	slog.Info("matcher stopped")
	return nil
}

func main() {
	out, closeLog := workerconfig.OpenServiceLog("matcher.log", os.Stdout, "./logs")
	defer closeLog()
	slog.SetDefault(slog.New(slog.NewJSONHandler(out, nil)))
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
