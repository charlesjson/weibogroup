package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"os"
	"os/signal"
	"path/filepath"
	"runtime"
	"strconv"
	"sync"
	"syscall"
	"time"
	_ "time/tzdata"

	"github.com/lib/pq"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	migrations "weibogroup/drizzle-pg"
	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
)

type backfillKey struct {
	AccountID string
	GroupID   string
	MessageID string
}

type alertPayloadJSON struct {
	Content     *string `json:"content"`
	SenderUID   *string `json:"senderUid"`
	SenderName  *string `json:"senderName"`
	MessageTime *int64  `json:"messageTime"`
	GroupName   *string `json:"groupName"`
}

func backfill(gdb *gorm.DB) func(context.Context) error {
	var cursor *backfillKey
	const pageSize = 2000
	return func(ctx context.Context) error {
		var candidates []struct {
			AccountID     string `gorm:"column:account_id"`
			GroupID       string `gorm:"column:group_id"`
			MessageID     string `gorm:"column:message_id"`
			AlertEligible int    `gorm:"column:alert_eligible"`
			IsDeleted     int    `gorm:"column:is_deleted"`
		}
		q := gdb.WithContext(ctx).Model(&models.Message{}).
			Select("account_id, group_id, message_id, alert_eligible, is_deleted").
			Order("account_id ASC, group_id ASC, message_id ASC").
			Limit(pageSize)
		if cursor != nil {
			q = q.Where("(account_id, group_id, message_id) > (?, ?, ?)", cursor.AccountID, cursor.GroupID, cursor.MessageID)
		}
		if err := q.Scan(&candidates).Error; err != nil {
			return err
		}
		if len(candidates) == pageSize {
			last := candidates[len(candidates)-1]
			cursor = &backfillKey{AccountID: last.AccountID, GroupID: last.GroupID, MessageID: last.MessageID}
		} else {
			cursor = nil
		}
		var eligible []backfillKey
		for _, c := range candidates {
			if c.AlertEligible == 1 && c.IsDeleted == 0 {
				eligible = append(eligible, backfillKey{AccountID: c.AccountID, GroupID: c.GroupID, MessageID: c.MessageID})
			}
		}
		if len(eligible) == 0 {
			return nil
		}
		existing := make(map[backfillKey]bool, len(eligible))
		for i := 0; i < len(eligible); i += 500 {
			chunk := eligible[i:min(i+500, len(eligible))]
			tuples := make([][]any, len(chunk))
			for j, k := range chunk {
				tuples[j] = []any{k.AccountID, k.GroupID, k.MessageID}
			}
			var found []models.AlertEvent
			if err := gdb.WithContext(ctx).Model(&models.AlertEvent{}).
				Select("account_id, group_id, message_id").
				Where("(account_id, group_id, message_id) IN ?", tuples).
				Find(&found).Error; err != nil {
				return err
			}
			for _, f := range found {
				existing[backfillKey{AccountID: f.AccountID, GroupID: f.GroupID, MessageID: f.MessageID}] = true
			}
		}
		var missing []backfillKey
		for _, k := range eligible {
			if !existing[k] {
				missing = append(missing, k)
			}
		}
		if len(missing) == 0 {
			return nil
		}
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
				return err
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
					return err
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
			if err := gdb.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).CreateInBatches(&events, 250).Error; err != nil {
				return err
			}
		}
		return nil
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
	db, err := workerconfig.OpenDB(cfg.DatabaseURL, "matcher")
	if err != nil {
		return err
	}
	defer db.Close()
	zone, err := time.LoadLocation(cfg.Timezone)
	if err != nil {
		return errors.New("invalid matcher timezone")
	}
	for {
		if err = migrations.Apply(ctx, db); err == nil {
			break
		}
		if ctx.Err() != nil {
			return nil
		}
		logFailure("database migration", 0, err)
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(2 * time.Second):
		}
	}
	gdb, err := workerconfig.OpenGorm(db)
	if err != nil {
		return err
	}
	var tasks sync.WaitGroup
	tasks.Add(2)
	go func() { defer tasks.Done(); periodic(ctx, "backfill", 5*time.Second, backfill(gdb)) }()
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
	w := worker{gdb, zone, regex}
	slog.Info("matcher starting")
	periodic(ctx, "match", 5*time.Second, w.tick)
	tasks.Wait()
	slog.Info("matcher stopped")
	return nil
}

func main() {
	var out io.Writer = os.Stdout
	dir := os.Getenv("LOG_DIR")
	if dir == "" {
		dir = "./logs"
	}
	if os.MkdirAll(dir, 0755) == nil {
		if f, err := os.OpenFile(filepath.Join(dir, "matcher.log"), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0644); err == nil {
			defer f.Close()
			out = io.MultiWriter(os.Stdout, f)
		}
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(out, nil)))
	if err := run(); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
