// The transitional viewer can own selected read and write routes while the remaining
// routes are served by an explicitly configured legacy viewer.
package main

import (
	"context"
	"database/sql"
	"errors"
	"flag"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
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
	docs := flag.String("docs", "dist/viewer-docs", "built OpenAPI and Swagger UI directory")
	flag.Parse()
	if *handback {
		if *groups != flag.Lookup("groups").DefValue && *groups != "legacy" {
			return errors.New("-handback selects only legacy routes")
		}
		*groups = "legacy"
	}
	cfg, err := workerconfig.LoadViewer(*config)
	if err != nil {
		return err
	}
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
		var readOnly string
		err = pool.QueryRowContext(ctx, "show transaction_read_only").Scan(&readOnly)
		detach()
		if err != nil {
			return err
		}
		if readOnly != "on" {
			return errors.New("shadow requires a read-only connection")
		}
	} else if *groups != "legacy" {
		db, err := archive.Open(ctx, cfg.DatabaseURL, "viewer", nil)
		if err != nil {
			return err
		}
		defer db.SQL.Close()
		pool = db.SQL
	}
	handler, err := viewer.New(pool, cfg, *groups, *legacy, *ingress, *public, *docs, *shadow)
	if err != nil {
		return err
	}
	defer handler.Close()
	listener, err := net.Listen("tcp", net.JoinHostPort(*host, cfg.ViewerListenPort))
	if err != nil {
		return err
	}
	server := http.Server{Handler: handler, ReadHeaderTimeout: 10 * time.Second}
	done := make(chan error, 1)
	go func() { done <- server.Serve(listener) }()
	fmt.Fprintln(os.Stderr, "viewer listening", listener.Addr())
	select {
	case err := <-done:
		return err
	case <-ctx.Done():
		// Stop accepting first and let admitted handlers finish their database
		// transactions and responses. The cutover waits for process exit.
		return server.Shutdown(context.Background())
	}
}
func main() {
	ctx, cancel := signal.NotifyContext(context.Background(), syscall.SIGTERM, os.Interrupt)
	defer cancel()
	if err := run(ctx); err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
