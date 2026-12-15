package main

import (
	"context"
	"database/sql"
	"errors"
	"flag"
	"fmt"
	"github.com/redis/go-redis/v9"
	"google.golang.org/grpc"
	"log/slog"
	"net"
	"os"
	"os/signal"
	"path/filepath"
	"syscall"
	"time"
	_ "time/tzdata"
	"weibogroup/internal/archive"
	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
	pb "weibogroup/rpc"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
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
					Where(&models.AIAnalysisJob{ID: j.id, ClaimToken: &j.lease, Status: "running"}).
					Update("updated_at", models.NowEpochExpr())
				if res.Error == nil && res.RowsAffected == 0 {
					cancel()
					return
				}
			}
		}
	}()
	params, _, perr := parseJobParamsJSON(j.paramsJSON)
	if perr != nil {
		err = &failure{"INVALID_ANALYSIS_REQUEST", perr.Error()}
	} else {
		resolvedCfg, rej, rerr := w.effectiveForJob(run, j.profileID, j.model, j.reasoningEffort, params)
		if rerr != nil {
			err = rerr
		} else if rej != nil {
			err = &failure{rej.Code, rej.Error}
		} else {
			c = resolvedCfg
		}
	}
	a := analysis{w: w, c: c, j: j, z: w.zone, ids: map[string]bool{}, next: map[string]continuation{}, budget: c.MaxInput}
	var content string
	if err == nil && j.zone != "" {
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
		_ = gdb.WithContext(cleanup).Transaction(func(tx *gorm.DB) error {
			var cur models.AIAnalysisJob
			err := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
				Where(&models.AIAnalysisJob{ID: j.id, ClaimToken: &j.lease, Status: "running"}).
				Take(&cur).Error
			if errors.Is(err, gorm.ErrRecordNotFound) {
				return nil
			}
			if err != nil {
				return err
			}
			var cleanupUpdates map[string]any
			if cur.WriteStartedAt == nil {
				cleanupUpdates = map[string]any{
					"claim_token": nil,
					"status":      "queued",
					"started_at":  nil,
					"finished_at": nil,
					"error_code":  nil,
					"error":       nil,
					"updated_at":  models.NowEpochExpr(),
				}
				if a.reasoningContent() != nil {
					cleanupUpdates["reasoning_content"] = nil
				}
				if a.thinkingDurationMs() != nil {
					cleanupUpdates["thinking_duration_ms"] = nil
				}
			} else {
				cleanupUpdates = map[string]any{
					"claim_token": nil,
					"status":      "failed",
					"finished_at": models.NowEpochExpr(),
					"error_code":  "AI_WRITE_RESULT_UNCERTAIN",
					"error":       uncertain,
					"updated_at":  models.NowEpochExpr(),
				}
				if rc := a.reasoningContent(); rc != nil {
					cleanupUpdates["reasoning_content"] = *rc
				}
				if dur := a.thinkingDurationMs(); dur != nil {
					cleanupUpdates["thinking_duration_ms"] = *dur
				}
			}
			return tx.Model(&models.AIAnalysisJob{}).
				Where(&models.AIAnalysisJob{ID: j.id, ClaimToken: &j.lease, Status: "running"}).
				Updates(cleanupUpdates).Error
		})
		return
	}
	if err == nil {
		err = gdb.WithContext(ctx).Model(&models.AIAnalysisJob{}).
			Where(&models.AIAnalysisJob{ID: j.id, ClaimToken: &j.lease, Status: "running"}).
			Updates(map[string]any{
				"status":                "succeeded",
				"claim_token":           nil,
				"content":               content,
				"reasoning_content":     a.reasoningContent(),
				"thinking_duration_ms":  a.thinkingDurationMs(),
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
		err = gdb.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
			var cur models.AIAnalysisJob
			qerr := tx.Clauses(clause.Locking{Strength: "UPDATE"}).
				Where(&models.AIAnalysisJob{ID: j.id, ClaimToken: &j.lease, Status: "running"}).
				Take(&cur).Error
			if errors.Is(qerr, gorm.ErrRecordNotFound) {
				return nil
			}
			if qerr != nil {
				return qerr
			}
			var failUpdates map[string]any
			if cur.WriteStartedAt == nil && retry {
				failUpdates = map[string]any{
					"claim_token":          nil,
					"status":               "queued",
					"error_code":           nil,
					"error":                nil,
					"started_at":           nil,
					"finished_at":          nil,
					"reasoning_content":    nil,
					"thinking_duration_ms": nil,
					"content":              nil,
					"updated_at":           models.NowEpochExpr(),
				}
			} else {
				errCode := f.code
				errMsg := clip(f.detail, 500)
				if cur.WriteStartedAt != nil {
					errCode = "AI_WRITE_RESULT_UNCERTAIN"
					errMsg = uncertain
				}
				failUpdates = map[string]any{
					"claim_token": nil,
					"status":      "failed",
					"error_code":  errCode,
					"error":       errMsg,
					"finished_at": models.NowEpochExpr(),
					"updated_at":  models.NowEpochExpr(),
				}
				if rc := a.reasoningContent(); rc != nil {
					failUpdates["reasoning_content"] = *rc
				}
				if dur := a.thinkingDurationMs(); dur != nil {
					failUpdates["thinking_duration_ms"] = *dur
				}
			}
			return tx.Model(&models.AIAnalysisJob{}).
				Where(&models.AIAnalysisJob{ID: j.id, ClaimToken: &j.lease, Status: "running"}).
				Updates(failUpdates).Error
		})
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
	opened, err := archive.Open(ctx, cfg.DatabaseURL, "analysis-worker", func(error) {})
	if err != nil {
		return err
	}
	db, gdb := opened.SQL, opened.ORM
	defer db.Close()
	if err = env.LLM.seed(ctx, db); err != nil {
		return errors.New("cannot initialize model settings")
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
	out, closeLog := workerconfig.OpenServiceLog("analysis-worker.log", os.Stdout, "")
	defer closeLog()
	slog.SetDefault(slog.New(slog.NewJSONHandler(out, nil)))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if err := run(ctx); err != nil && ctx.Err() == nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
