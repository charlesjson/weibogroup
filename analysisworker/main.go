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
	"weibogroup/internal/workerconfig"
	pb "weibogroup/rpc"
)

func (w *worker) work(ctx context.Context, j job, c settings) {
	defer w.workers.Done()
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
				r, err := w.db.ExecContext(run, `UPDATE ai_analysis_jobs SET updated_at=extract(epoch from now())::int WHERE id=$1 AND claim_token=$2 AND status='running'`, j.id, j.lease)
				if err == nil {
					n, _ := r.RowsAffected()
					if n == 0 {
						cancel()
						return
					}
				}
			}
		}
	}()
	a := analysis{w: w, c: c, j: j, z: w.zone, ids: map[string]bool{}, next: map[string]continuation{}, budget: c.MaxInput}
	var content string
	var err error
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
		_, _ = w.db.ExecContext(cleanup, `UPDATE ai_analysis_jobs SET claim_token=NULL, status=CASE WHEN write_started_at IS NULL THEN 'queued' ELSE 'failed' END, started_at=CASE WHEN write_started_at IS NOT NULL THEN started_at END, finished_at=CASE WHEN write_started_at IS NOT NULL THEN extract(epoch from now())::int END,error_code=CASE WHEN write_started_at IS NOT NULL THEN 'AI_WRITE_RESULT_UNCERTAIN' END,error=CASE WHEN write_started_at IS NOT NULL THEN $3::text END,updated_at=extract(epoch from now())::int WHERE id=$1 AND claim_token=$2 AND status='running'`, j.id, j.lease, uncertain)
		return
	}
	if err == nil {
		_, err = w.db.ExecContext(ctx, `UPDATE ai_analysis_jobs SET status='succeeded',claim_token=NULL,content=$3,model=$4,message_count=$5,sampled_message_count=$6,used_message_count=$7,truncated=$8,processed_chunks=$9,total_chunks=$9,finished_at=extract(epoch from now())::int,updated_at=extract(epoch from now())::int WHERE id=$1 AND claim_token=$2 AND status='running'`, j.id, j.lease, content, c.Profile.Model, a.count, a.sampled, a.used, bit(a.truncated), a.chunks)
	} else {
		f := &failure{"LLM_PROVIDER_ERROR", "Analysis failed"}
		var specific *failure
		if errors.As(err, &specific) {
			f = specific
		}
		retry := (f.code == "LLM_PROVIDER_TIMEOUT" || f.code == "LLM_PROVIDER_REQUEST_FAILED" || f.code == "LLM_PROVIDER_RESPONSE_READ_FAILED") && j.attempt < 2
		_, err = w.db.ExecContext(ctx, `UPDATE ai_analysis_jobs SET claim_token=NULL,status=CASE WHEN write_started_at IS NULL AND $5 THEN 'queued' ELSE 'failed' END,error_code=CASE WHEN write_started_at IS NOT NULL THEN 'AI_WRITE_RESULT_UNCERTAIN' WHEN NOT $5 THEN $3::text END,error=CASE WHEN write_started_at IS NOT NULL THEN $6::text WHEN NOT $5 THEN $4::text END,started_at=CASE WHEN write_started_at IS NOT NULL OR NOT $5 THEN started_at END,finished_at=CASE WHEN write_started_at IS NOT NULL OR NOT $5 THEN extract(epoch from now())::int END,updated_at=extract(epoch from now())::int WHERE id=$1 AND claim_token=$2 AND status='running'`, j.id, j.lease, f.code, clip(f.detail, 500), retry, uncertain)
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
	w := worker{db: db, cfg: env, zone: z, rates: map[string]window{}, wake: make(chan struct{}, 1)}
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
	ended := make(chan struct{})
	go func() { defer close(ended); w.loop(work) }()
	go func() { <-work.Done(); server.GracefulStop() }()
	slog.Info("analysis worker ready")
	err = server.Serve(ln)
	stop()
	<-ended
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
