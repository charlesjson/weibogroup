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

type backfillKey struct {
	AccountID string `gorm:"column:account_id"`
	GroupID   string `gorm:"column:group_id"`
	MessageID string `gorm:"column:message_id"`
}

type alertPayloadJSON struct {
	Content     *string `json:"content"`
	SenderUID   *string `json:"senderUid"`
	SenderName  *string `json:"senderName"`
	MessageTime *int64  `json:"messageTime"`
	GroupName   *string `json:"groupName"`
}

func backfill(gdb *gorm.DB) func(context.Context) error {
	step := backfillStep(gdb)
	return func(ctx context.Context) error {
		_, err := step(ctx)
		return err
	}
}

func backfillStep(gdb *gorm.DB) func(context.Context) (bool, error) {
	var cursor *backfillKey
	var fullSweepDone bool
	var lastFullSweep time.Time
	const pageSize = 2000
	return func(ctx context.Context) (bool, error) {
		var missing []backfillKey
		if fullSweepDone && cursor == nil && time.Since(lastFullSweep) >= 24*time.Hour {
			fullSweepDone = false
		}
		windowed := fullSweepDone && cursor == nil
		notExistsSub := gdb.Session(&gorm.Session{NewDB: true}).
			Model(&models.AlertEvent{}).
			Select("1").
			Where("alert_events.account_id = m.account_id AND alert_events.group_id = m.group_id AND alert_events.message_id = m.message_id")
		q := gdb.WithContext(ctx).Table("messages AS m").
			Select("m.account_id, m.group_id, m.message_id").
			Where("m.alert_eligible = 1 AND m.is_deleted = 0").
			Where("NOT EXISTS (?)", notExistsSub).
			Order("m.account_id ASC, m.group_id ASC, m.message_id ASC").
			Limit(pageSize)
		if windowed {
			q = q.Where("m.inserted_at >= ?", time.Now().Unix()-3600)
		}
		if cursor != nil {
			q = q.Where("(m.account_id, m.group_id, m.message_id) > (?, ?, ?)", cursor.AccountID, cursor.GroupID, cursor.MessageID)
		}
		if err := q.Scan(&missing).Error; err != nil {
			return false, err
		}
		hasMore := len(missing) == pageSize
		if hasMore {
			last := missing[len(missing)-1]
			cursor = &backfillKey{AccountID: last.AccountID, GroupID: last.GroupID, MessageID: last.MessageID}
		} else {
			cursor = nil
			if !windowed {
				fullSweepDone = true
				lastFullSweep = time.Now()
			}
		}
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
			if err := gdb.WithContext(ctx).Table("messages AS m").
				Select("m.account_id, m.group_id, m.message_id, m.source, m.content, m.sender_uid, coalesce(m.sender_name, u.screen_name) AS sender_name, m.message_time, g.name AS group_name, m.inserted_at").
				Joins("LEFT JOIN groups AS g ON g.account_id = m.account_id AND g.group_id = m.group_id").
				Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
				Where("(m.account_id, m.group_id, m.message_id) IN ? AND m.is_deleted=0 AND m.alert_eligible=1", tuples).
				Scan(&rows).Error; err != nil {
				return hasMore, err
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
					return hasMore, err
				}
				events = append(events, models.AlertEvent{
					AccountID:   r.AccountID,
					GroupID:     r.GroupID,
					MessageID:   r.MessageID,
					Source:      r.Source,
					PayloadJSON: string(payloadBytes),
					Status:      "pending",
					CreatedAt:   r.InsertedAt,
				})
			}
			res := gdb.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).CreateInBatches(&events, 250)
			if res.Error != nil {
				return hasMore, res.Error
			}
			if res.RowsAffected > 0 {
				inserted = true
			}
		}
		if inserted {
			pgnotify.Notify(ctx, gdb, pgnotify.ChannelAlertEvents)
		}
		return hasMore, nil
	}
}

func periodicBackfill(ctx context.Context, minInterval, maxInterval time.Duration, step func(context.Context) (bool, error)) {
	delay := minInterval
	for ctx.Err() == nil {
		more, err := step(ctx)
		if err != nil && ctx.Err() == nil {
			logFailure("backfill", 0, err)
			delay = minInterval
		} else if more {
			delay = minInterval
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
		periodicBackfill(ctx, 5*time.Second, 60*time.Second, backfillStep(gdb))
	}()
	go func() {
		defer tasks.Done()
		periodic(ctx, "prune", reconcileInterval(), func(ctx context.Context) error {
			return gdb.WithContext(ctx).Where("created_at < ?", time.Now().Unix()-90*86400).Delete(&models.ActivityLog{}).Error
		})
	}()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	regex := newRegexEngine()
	defer regex.close()
	wakeAlerts, closeAlertListener := pgnotify.Listen(ctx, cfg.DatabaseURL, "matcher", pgnotify.ChannelAlertEvents)
	defer closeAlertListener()
	w := worker{gdb, zone, regex}
	slog.Info("matcher starting")
	for ctx.Err() == nil {
		if err := w.tick(ctx); err != nil && ctx.Err() == nil {
			logFailure("match", 0, err)
		}
		if !pgnotify.WaitOrNotify(ctx, wakeAlerts, 5*time.Second) {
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
