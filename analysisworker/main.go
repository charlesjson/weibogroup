package main

import (
	"context"
	"database/sql"
	"errors"
	"flag"
	"fmt"
	"github.com/redis/go-redis/v9"
	"google.golang.org/grpc"
	"io"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"syscall"
	"time"
	_ "time/tzdata"
	migrations "weibogroup/drizzle-pg"
	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
	pb "weibogroup/rpc"

	"gorm.io/gorm"
)

func (w *worker) work(ctx context.Context, j job, c settings) {
	defer w.workers.Done()
	gdb, err := w.orm()
	if err != nil {
		return
	}
	run, cancel := context.WithCancel(ctx)
	defer cancel()
	beatDone := make(chan struct{})
	defer func() { cancel(); <-beatDone }()
	go func() {
		defer close(beatDone)
		timer := time.NewTicker(30 * time.Second)
		defer timer.Stop()
		for {
			select {
			case <-run.Done():
				return
			case <-timer.C:
				res := gdb.WithContext(run).Model(&models.AIAnalysisJob{}).
					Where("id = ? AND claim_token = ? AND status = ?", j.id, j.lease, "running").
					Update("updated_at", models.NowEpochExpr())
				if res.Error == nil && res.RowsAffected == 0 {
					cancel()
					return
				}
			}
		}
	}()
	a := analysis{w: w, c: c, j: j, z: w.zone, ids: map[string]bool{}, next: map[string]continuation{}, budget: c.MaxInput}
	var content string
	if j.zone != "" {
		a.z, err = time.LoadLocation(j.zone)
	}
	if err == nil {
		if v := c.available(); v != nil {
			err = &failure{v.Code, v.Error}
		} else {
			content, err = a.execute(run)
		}
	}
	if ctx.Err() != nil {
		cleanup, cancelCleanup := context.WithTimeout(context.WithoutCancel(ctx), 3*time.Second)
		defer cancelCleanup()
		_ = gdb.WithContext(cleanup).Model(&models.AIAnalysisJob{}).
			Where("id = ? AND claim_token = ? AND status = ?", j.id, j.lease, "running").
			Updates(map[string]any{
				"claim_token": nil,
				"status":      gorm.Expr("CASE WHEN write_started_at IS NULL THEN 'queued' ELSE 'failed' END"),
				"started_at":  gorm.Expr("CASE WHEN write_started_at IS NOT NULL THEN started_at END"),
				"finished_at": gorm.Expr("CASE WHEN write_started_at IS NOT NULL THEN extract(epoch from now())::int END"),
				"error_code":  gorm.Expr("CASE WHEN write_started_at IS NOT NULL THEN 'AI_WRITE_RESULT_UNCERTAIN' END"),
				"error":       gorm.Expr("CASE WHEN write_started_at IS NOT NULL THEN ?::text END", uncertain),
				"updated_at":  models.NowEpochExpr(),
			}).Error
		return
	}
	if err == nil {
		err = gdb.WithContext(ctx).Model(&models.AIAnalysisJob{}).
			Where("id = ? AND claim_token = ? AND status = ?", j.id, j.lease, "running").
			Updates(map[string]any{
				"status":                "succeeded",
				"claim_token":           nil,
				"content":               content,
				"model":                 c.Profile.Model,
				"message_count":         a.count,
				"sampled_message_count": a.sampled,
				"used_message_count":    a.used,
				"truncated":             bit(a.truncated),
				"processed_chunks":      a.chunks,
				"total_chunks":          a.chunks,
				"finished_at":           models.NowEpochExpr(),
				"updated_at":            models.NowEpochExpr(),
			}).Error
	} else {
		f := &failure{"LLM_PROVIDER_ERROR", "Analysis failed"}
		var specific *failure
		if errors.As(err, &specific) {
			f = specific
		}
		retry := (f.code == "LLM_PROVIDER_TIMEOUT" || f.code == "LLM_PROVIDER_REQUEST_FAILED" || f.code == "LLM_PROVIDER_RESPONSE_READ_FAILED") && j.attempt < 2
		err = gdb.WithContext(ctx).Model(&models.AIAnalysisJob{}).
			Where("id = ? AND claim_token = ? AND status = ?", j.id, j.lease, "running").
			Updates(map[string]any{
				"claim_token": nil,
				"status":      gorm.Expr("CASE WHEN write_started_at IS NULL AND ? THEN 'queued' ELSE 'failed' END", retry),
				"error_code":  gorm.Expr("CASE WHEN write_started_at IS NOT NULL THEN 'AI_WRITE_RESULT_UNCERTAIN' WHEN NOT ? THEN ?::text END", retry, f.code),
				"error":       gorm.Expr("CASE WHEN write_started_at IS NOT NULL THEN ?::text WHEN NOT ? THEN ?::text END", uncertain, retry, clip(f.detail, 500)),
				"started_at":  gorm.Expr("CASE WHEN write_started_at IS NOT NULL OR NOT ? THEN started_at END", retry),
				"finished_at": gorm.Expr("CASE WHEN write_started_at IS NOT NULL OR NOT ? THEN extract(epoch from now())::int END", retry),
				"updated_at":  models.NowEpochExpr(),
			}).Error
	}
	if err != nil {
		slog.Error("cannot persist analysis result", "job", j.id)
	}
}
func (w *worker) loop(ctx context.Context) {
	tick := time.NewTicker(2 * time.Second)
	defer tick.Stop()
	for ctx.Err() == nil {
		if err := w.recover(ctx); err == nil {
			for n := 0; n < 50; n++ {
				c, err := w.effective(ctx)
				if err != nil {
					break
				}
				j, err := w.claim(ctx, c.Concurrent)
				if err != nil {
					if !errors.Is(err, sql.ErrNoRows) && ctx.Err() == nil {
						slog.Warn("analysis claim failed")
					}
					break
				}
				w.workers.Add(1)
				go w.work(ctx, j, c)
			}
		} else if ctx.Err() == nil {
			slog.Warn("analysis recovery failed")
		}
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
		case <-w.wake:
		}
	}
}
func listen(path string) (net.Listener, error) {
	if err := os.MkdirAll(filepath.Dir(path), 0700); err != nil {
		return nil, err
	}
	if st, err := os.Lstat(path); err == nil {
		if st.Mode()&os.ModeSocket == 0 {
			return nil, errors.New("socket path is occupied")
		}
		c, err := net.DialTimeout("unix", path, time.Second)
		if err == nil {
			c.Close()
			return nil, errors.New("analysis listener already running")
		}
		if !errors.Is(err, syscall.ECONNREFUSED) {
			return nil, err
		}
		now, err := os.Lstat(path)
		if err != nil || !os.SameFile(st, now) {
			return nil, errors.New("socket changed during startup")
		}
		if err = os.Remove(path); err != nil {
			return nil, err
		}
	} else if !os.IsNotExist(err) {
		return nil, err
	}
	ln, err := net.Listen("unix", path)
	if err == nil {
		if err = os.Chmod(path, 0600); err != nil {
			ln.Close()
			return nil, err
		}
	}
	return ln, err
}
func run(ctx context.Context) error {
	const lazy = "WEIBOGROUP_LAZYCAT_ANALYSIS"
	if err := workerconfig.Wait(ctx, lazy); err != nil {
		return err
	}
	cfg, err := workerconfig.Load(lazy)
	if err != nil {
		return err
	}
	env, err := loadSettings()
	if err != nil {
		return err
	}
	z, err := time.LoadLocation(cfg.Timezone)
	if err != nil {
		return err
	}
	db, err := workerconfig.OpenDB(cfg.DatabaseURL, "analysis-worker")
	if err != nil {
		return err
	}
	defer db.Close()
	for {
		if err = migrations.Apply(ctx, db); err == nil {
			break
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
	if err = env.LLM.seed(ctx, db); err != nil {
		return errors.New("cannot initialize model settings")
	}
	gdb, err := workerconfig.OpenGorm(db)
	if err != nil {
		return err
	}
	w := worker{
		db:       db,
		gdb:      gdb,
		semantic: newSemanticIndexer(gdb, env),
		cfg:      env,
		zone:     z,
		rates:    map[string]window{},
		wake:     make(chan struct{}, 1),
	}
	if env.RedisURL != "" {
		opts, err := redis.ParseURL(env.RedisURL)
		if err != nil {
			return errors.New("invalid Redis URL")
		}
		c := redis.NewClient(opts)
		probe, cancel := context.WithTimeout(ctx, 2*time.Second)
		err = c.Ping(probe).Err()
		cancel()
		if err == nil {
			w.cache = c
			defer c.Close()
		} else {
			c.Close()
			slog.Warn("using in-process analysis rate limiter")
		}
	}
	path := first(os.Getenv("AI_ANALYSIS_SOCKET"), "./data/analysis-rpc/service.sock")
	ln, err := listen(path)
	if err != nil {
		return err
	}
	defer ln.Close()
	server := grpc.NewServer()
	pb.RegisterAnalysisServer(server, &w)
	work, stop := context.WithCancel(ctx)
	defer stop()
	stopHTTP, err := w.serveControlSocket(work, path)
	if err != nil {
		return err
	}
	defer stopHTTP()
	ended := make(chan struct{})
	go func() { defer close(ended); w.loop(work) }()
	semanticEnded := make(chan struct{})
	go func() { defer close(semanticEnded); w.semantic.RunLoop(work) }()
	go func() { <-work.Done(); server.GracefulStop() }()
	slog.Info("analysis worker ready")
	err = server.Serve(ln)
	stop()
	<-ended
	<-semanticEnded
	w.workers.Wait()
	return err
}
func main() {
	flag.Parse()
	if os.Geteuid() == 0 && os.Getenv("AI_ANALYSIS_SOCKET") == "/app/run/analysis/service.sock" { // Bootstrap the dedicated bind root on a fresh installation.
		dir := "/app/run/analysis"
		if err := os.MkdirAll(dir, 0700); err != nil {
			panic(err)
		}
		if err := os.Chown(dir, 1000, 1000); err != nil {
			panic(err)
		}
		if err := syscall.Setgroups(nil); err != nil {
			panic(err)
		}
		if err := syscall.Setgid(1000); err != nil {
			panic(err)
		}
		if err := syscall.Setuid(1000); err != nil {
			panic(err)
		}
	}
	var out io.Writer = os.Stdout
	if dir := strings.TrimSpace(os.Getenv("LOG_DIR")); dir != "" {
		if os.MkdirAll(dir, 0755) == nil {
			if f, err := os.OpenFile(filepath.Join(dir, "analysis-worker.log"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0644); err == nil {
				defer f.Close()
				out = io.MultiWriter(out, f)
			}
		}
	}
	slog.SetDefault(slog.New(slog.NewJSONHandler(out, nil)))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if err := run(ctx); err != nil && ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
