// The transitional viewer can own selected read and write routes while the remaining
// routes are served by an explicitly configured legacy viewer.
package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"flag"
	"fmt"
	"log"
	"log/slog"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"strings"
	"syscall"
	"time"

	"weibogroup/internal/archive"
	"weibogroup/internal/viewer"
	"weibogroup/internal/workerconfig"
)

func run(ctx context.Context) error {
	config := flag.String("config", "", "application config file")
	host := flag.String("host", "127.0.0.1", "listener interface")
	groups := flag.String("groups", "health,static,docs,directory,history,messages,unread", "comma-separated Go route groups, or legacy")
	ingress := flag.String("trusted-ingress", "", "comma-separated immediate ingress IPs trusted for client identity and protocol")
	handback := flag.Bool("handback", false, "serve legacy routes with permanent account deletion closed")
	legacy := flag.String("legacy-url", "", "upstream for unselected routes")
	shadow := flag.Bool("shadow", false, "suppress credential accounting on Go read requests")
	public := flag.String("public", "public", "built frontend directory")
	exportDirectory := flag.String("legacy-export-dir", "data/exports", "shared legacy export metadata directory for native jobs WS")
	docs := flag.String("docs", "dist/viewer-docs", "built OpenAPI and Swagger UI directory")
	handoff := flag.Bool("handoff", false, "perform the checked Compose handback (docker/handback.sh)")
	stateDir := flag.String("handoff-dir", "", "private local handoff control and final drain report directory")
	targetProbe := flag.Bool("handoff-target", false, "report the observed PG/Redis target and private configuration snapshot")
	redisBinding := flag.Bool("redis-binding", false, "report effective Redis instance and logical DB without writes")
	retirementID := flag.String("media-retirement-id", "", "stable handoff operation identity for resumable retirement")
	checkMedia := flag.Bool("check-media-handoff", false, "check shared media cache handoff resources")
	retireMedia := flag.Bool("retire-media-generation", false, "retire drained media writers before releasing legacy refreshes")
	checkResources := flag.Bool("check-resources", false, "validate candidate request resources without opening a listener")
	status := flag.Bool("handoff-status", false, "read the local running Viewer's handoff status and exit")
	healthcheck := flag.Bool("healthcheck", false, "probe local viewer HTTP readiness and exit")
	healthcheckURL := flag.String("healthcheck-url", "http://127.0.0.1:8787/health/ready", "URL probed by -healthcheck")
	flag.Parse()
	if *healthcheck {
		return runHealthcheck(ctx, *healthcheckURL)
	}
	if *checkResources {
		return printGuardResources(*docs)
	}
	if *handoff {
		return composeHandback()
	}
	if *status {
		return readHandoffState(*stateDir)
	}
	if *handback {
		if *groups != flag.Lookup("groups").DefValue && *groups != "legacy" {
			return errors.New("-handback selects only legacy routes")
		}
		*groups = "legacy"
	}
	if *targetProbe {
		if err := quietTargetProbe(); err != nil {
			return err
		}
		return printHandoffTarget(ctx, *config)
	}
	cfg, err := workerconfig.LoadViewer(*config)
	if err != nil {
		return err
	}
	if err := verifyHandoffApproval(ctx, cfg, *retirementID); err != nil {
		return err
	}
	if *redisBinding {
		bounded, cancel := context.WithTimeout(ctx, 10*time.Second)
		defer cancel()
		binding, err := viewer.InspectRedisBinding(bounded, cfg)
		if err != nil {
			return err
		}
		data, _ := json.Marshal(binding)
		fmt.Println("REDIS_BINDING=" + string(data))
		return nil
	}
	if *checkMedia || *retireMedia {
		return viewer.CheckMediaHandoff(ctx, cfg, *checkMedia, *retirementID)
	}
	logOut, closeLog := workerconfig.OpenServiceLog("viewer.log", os.Stderr, "")
	defer closeLog()
	log.SetOutput(logOut)
	slog.SetDefault(slog.New(slog.NewJSONHandler(logOut, nil)))
	var pool *sql.DB
	if *shadow {
		// A shadow reads an already migrated copy. The database itself rejects writes
		// on every pooled connection, including future handlers and authentication.
		u, err := url.Parse(cfg.DatabaseURL)
		if err != nil {
			return errors.New("invalid database URL")
		}
		q := u.Query()
		q.Set("default_transaction_read_only", "on")
		u.RawQuery = q.Encode()
		var detach func()
		pool, detach, err = workerconfig.OpenStartupPool(ctx, u.String(), "viewer-shadow")
		if err != nil {
			return err
		}
		defer pool.Close()
		orm, err := workerconfig.OpenGorm(pool)
		if err != nil {
			detach()
			return err
		}
		var readOnly string
		err = orm.WithContext(ctx).Table("(SELECT 1) AS _").Select("current_setting('transaction_read_only')").Scan(&readOnly).Error
		detach()
		if err != nil {
			return err
		}
		if readOnly != "on" {
			return errors.New("shadow requires a read-only connection")
		}
	} else if *groups != "legacy" {
		db, err := archive.Open(ctx, cfg.DatabaseURL, "viewer", func(retryErr error) {
			slog.Warn("viewer waiting for database migrations", "err", retryErr)
		})
		if err != nil {
			slog.Error("viewer database open failed", "err", err)
			return err
		}
		defer db.SQL.Close()
		pool = db.SQL
	} else {
		// The rollback guard reads native send receipts before forwarding a retry
		// to the released writer. It never applies migrations in legacy mode.
		pool, err = workerconfig.OpenDB(cfg.DatabaseURL, "viewer-handback")
		if err != nil {
			slog.Error("viewer legacy-mode database open failed", "err", err)
			return err
		}
		defer pool.Close()
	}
	var handoffState *handoffState
	if *stateDir != "" {
		if *shadow || (*groups != "legacy" && !strings.Contains(*groups, "account-management")) {
			return errors.New("handoff requires the native account-management routes or the guarded legacy mode")
		}
		mode := "native"
		if *groups == "legacy" {
			if !*handback {
				return errors.New("handoff requires -handback for legacy routes")
			}
			mode = "guard"
		}
		handoffState, err = startHandoffState(*stateDir, mode, pool, cfg)
		if err != nil {
			slog.Error("viewer handoff state init failed", "err", err)
			return err
		}
		defer handoffState.control.Close()
	}
	handler, err := viewer.New(pool, cfg, *groups, *legacy, *ingress, *public, *docs, *shadow)
	if err != nil {
		slog.Error("viewer server init failed", "err", err)
		return err
	}
	defer handler.Close()
	if *handback {
		if err := handler.SetLegacyMediaGuard(cfg); err != nil {
			slog.Error("viewer legacy media guard failed", "err", err)
			return err
		}
	}
	if *exportDirectory != "" {
		if err := handler.SetLegacyExportDirectory(*exportDirectory); err != nil {
			slog.Error("viewer legacy export directory init failed", "err", err)
			return err
		}
	}
	listener, err := net.Listen("tcp", net.JoinHostPort(*host, cfg.ViewerListenPort))
	if err != nil {
		slog.Error("viewer listen failed", "err", err)
		return err
	}
	server := http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	fmt.Fprintln(logOut, "viewer listening", listener.Addr())
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		handler.StopAdmission()
		server.SetKeepAlivesEnabled(false)
		drained := make(chan error, 1)
		go func() { drained <- server.Shutdown(context.Background()) }()
		handler.StopRealtime()
		// Stop accepting first and let admitted handlers finish their database
		// transactions and responses. The cutover waits for process exit.
		if err := <-drained; err != nil {
			return err
		}
		if handoffState != nil {
			return handoffState.finish()
		}
		return nil
	}
}
func runHealthcheck(ctx context.Context, target string) error {
	probeCtx, cancel := context.WithTimeout(ctx, 3*time.Second)
	defer cancel()
	req, err := http.NewRequestWithContext(probeCtx, http.MethodGet, target, nil)
	if err != nil {
		return err
	}
	client := &http.Client{Timeout: 3 * time.Second}
	resp, err := client.Do(req)
	if err != nil {
		return err
	}
	_ = resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return fmt.Errorf("healthcheck returned HTTP %d", resp.StatusCode)
	}
	return nil
}

func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer cancel()
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
