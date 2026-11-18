package main

import (
	"context"
	"database/sql"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math"
	"net/url"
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
	migrations "weibogroup/drizzle-pg"
)

//go:embed backfill.sql
var backfillSQL string

func backfill(db *sql.DB) func(context.Context) error {
	var cursor [3]*string
	return func(ctx context.Context) error {
		var scanned, inserted int
		var raw []byte
		err := db.QueryRowContext(ctx, backfillSQL, cursor[0], cursor[1], cursor[2], 2000).Scan(&inserted, &scanned, &raw)
		if err != nil {
			return err
		}
		if scanned == 2000 {
			return json.Unmarshal(raw, &cursor)
		}
		cursor = [3]*string{}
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

func openDB(dsn string) (*sql.DB, error) {
	u, err := url.Parse(dsn)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
		return nil, errors.New("invalid database configuration")
	}
	params := u.Query()
	if !params.Has("sslmode") && os.Getenv("PGSSLMODE") == "" {
		params.Set("sslmode", "disable")
	}
	if !params.Has("application_name") {
		params.Set("application_name", "weibogroup-matcher")
	}
	u.RawQuery = params.Encode()
	db, err := sql.Open("postgres", u.String())
	if err != nil {
		return nil, errors.New("invalid PostgreSQL settings")
	}
	maxConn, _ := strconv.Atoi(os.Getenv("PG_POOL_MAX"))
	if maxConn <= 0 {
		maxConn = 10
	}
	db.SetMaxOpenConns(maxConn)
	return db, nil
}

func run() error {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if err := waitForConfig(ctx); err != nil {
		if ctx.Err() != nil {
			return nil
		}
		return err
	}
	cfg, err := loadConfig()
	if err != nil {
		return err
	}
	db, err := openDB(cfg.DatabaseURL)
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
	var tasks sync.WaitGroup
	tasks.Add(2)
	go func() { defer tasks.Done(); periodic(ctx, "backfill", 5*time.Second, backfill(db)) }()
	go func() {
		defer tasks.Done()
		periodic(ctx, "prune", reconcileInterval(), func(ctx context.Context) error {
			_, err := db.ExecContext(ctx, `DELETE FROM activity_logs WHERE created_at < $1`, time.Now().Unix()-90*86400)
			return err
		})
	}()
	runtime.LockOSThread()
	defer runtime.UnlockOSThread()
	regex := newRegexEngine()
	defer regex.close()
	w := worker{db, zone, regex}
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
