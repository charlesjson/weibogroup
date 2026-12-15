// Command weibogroup-viewer serves the Go-native Weibo group chat viewer API,
// WebSocket realtime hub, media proxy, AI analysis coordinator, and static assets.
package main

import (
	"context"
	"flag"
	"fmt"
	"log"
	"log/slog"
	"net"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"weibogroup/internal/archive"
	"weibogroup/internal/viewer"
	"weibogroup/internal/workerconfig"
)

const defaultRouteGroups = "identity,account-management,read-state,history-control,chat-write,notification-rules,notification-targets,notification-admin,message-management,exports,semantic-search,ai,read-post,realtime,media,health,docs,static,directory,history,messages,unread"

func run(ctx context.Context) error {
	config := flag.String("config", "", "application config file")
	host := flag.String("host", "127.0.0.1", "listener interface")
	groups := flag.String("groups", defaultRouteGroups, "comma-separated Go route groups")
	ingress := flag.String("trusted-ingress", "", "comma-separated immediate ingress IPs trusted for client identity and protocol")
	public := flag.String("public", "public", "built frontend directory")
	exportDirectory := flag.String("export-dir", "data/exports", "export output directory")
	docs := flag.String("docs", "assets/viewer-docs", "OpenAPI and Swagger UI directory")
	healthcheck := flag.Bool("healthcheck", false, "probe local viewer HTTP readiness and exit")
	healthcheckURL := flag.String("healthcheck-url", "http://127.0.0.1:8787/health/ready", "URL probed by -healthcheck")
	flag.Parse()
	if *healthcheck {
		return runHealthcheck(ctx, *healthcheckURL)
	}
	cfg, err := workerconfig.LoadViewer(*config)
	if err != nil {
		return err
	}
	logOut, closeLog := workerconfig.OpenServiceLog("viewer.log", os.Stderr, "")
	defer closeLog()
	log.SetOutput(logOut)
	slog.SetDefault(slog.New(slog.NewJSONHandler(logOut, nil)))

	db, err := archive.Open(ctx, cfg.DatabaseURL, "viewer", func(retryErr error) {
		slog.Warn("viewer waiting for database migrations", "err", retryErr)
	})
	if err != nil {
		slog.Error("viewer database open failed", "err", err)
		return err
	}
	defer db.SQL.Close()

	handler, err := viewer.New(db.SQL, cfg, *groups, *ingress, *public, *docs)
	if err != nil {
		slog.Error("viewer server init failed", "err", err)
		return err
	}
	defer handler.Close()
	if *exportDirectory != "" {
		if err := handler.SetExportDirectory(*exportDirectory); err != nil {
			slog.Error("viewer export directory init failed", "err", err)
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
		return <-drained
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
