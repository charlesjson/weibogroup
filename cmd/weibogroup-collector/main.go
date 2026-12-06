// Command weibogroup-collector runs the standalone pure-Go Weibo group chat
// collector (realtime WebIM stream, HTTP cookie refresh, history/catchup
// scheduler, quote repair, and QR onboarding) with zero Node.js or Playwright.
package main

import (
	"context"
	"flag"
	"fmt"
	"log/slog"
	"os"
	"os/signal"
	"strconv"
	"syscall"
	"time"

	"weibogroup/internal/archive"
	"weibogroup/internal/collector"
	"weibogroup/internal/realtime"
	"weibogroup/internal/workerconfig"
)

func shutdownTimeout() time.Duration {
	if raw := os.Getenv("SHUTDOWN_TIMEOUT_MS"); raw != "" {
		if ms, err := strconv.ParseInt(raw, 10, 64); err == nil && ms >= 1000 {
			return time.Duration(ms) * time.Millisecond
		}
	}
	return 25 * time.Second
}

func run(ctx context.Context, configPath string, once, noHistory, headed, debugBrowser bool, log *slog.Logger) (int, error) {
	cfg, err := workerconfig.LoadApplication(configPath)
	if err != nil {
		return 1, err
	}
	if noHistory {
		log.Warn("--no-history is deprecated and is a no-op; startup deferred work is queued as crawl jobs")
	}
	if headed || debugBrowser {
		log.Warn("Collector uses pure-Go HTTP/WebIM APIs. Use account management for QR login.")
	}
	log.Info("collector starting", "transport", "go-native", "realtime", cfg.RealtimeEnabled && !once)

	db, err := archive.Open(ctx, cfg.DatabaseURL, "collector", func(retryErr error) {
		log.Warn("waiting for database/migrations", "err", retryErr.Error())
	})
	if err != nil {
		return 1, err
	}
	defer db.SQL.Close()

	bus, err := realtime.New(cfg)
	if err != nil {
		log.Warn("event bus initialization failed; continuing without Redis pub/sub", "err", err.Error())
	} else {
		defer bus.Close()
	}

	store := collector.NewStore(db.SQL)
	results, err := collector.Run(ctx, store, bus, cfg, collector.RunOptions{Once: once}, log)
	if err != nil {
		return 1, err
	}
	if once {
		return collector.OneShotExitCode(results), nil
	}
	return 0, nil
}

func main() {
	configPath := flag.String("config", "", "application configuration path (default WEIBO_CHAT_CONFIG)")
	once := flag.Bool("once", false, "run one collection pass across enabled accounts and exit")
	noHistory := flag.Bool("no-history", false, "deprecated compatibility flag (no-op)")
	headed := flag.Bool("headed", false, "deprecated browser compatibility flag (no-op)")
	debugBrowser := flag.Bool("debug-browser", false, "deprecated browser compatibility flag (no-op)")
	flag.Parse()

	out, closeLog := workerconfig.OpenServiceLog("collector.log", os.Stdout, "")
	defer closeLog()
	log := slog.New(slog.NewJSONHandler(out, &slog.HandlerOptions{Level: slog.LevelInfo}))
	sigCtx, stopSignals := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stopSignals()

	// Enforce bounded shutdown timeout if graceful drain hangs.
	ctx, cancel := context.WithCancel(sigCtx)
	defer cancel()
	go func() {
		<-sigCtx.Done()
		log.Info("collector received shutdown signal")
		t := time.NewTimer(shutdownTimeout())
		defer t.Stop()
		select {
		case <-t.C:
			log.Warn("collector shutdown timed out; exiting")
			if *once {
				os.Exit(2)
			}
			os.Exit(0)
		case <-ctx.Done():
		}
	}()

	code, err := run(ctx, *configPath, *once, *noHistory, *headed, *debugBrowser, log)
	cancel()
	if err != nil {
		fmt.Fprintf(os.Stderr, "collector failed: %v\n", err)
		os.Exit(1)
	}
	if code != 0 {
		os.Exit(code)
	}
}
