// Apply the same archive migrations as the viewer and workers without starting
// a listener, scheduler or queue consumer.
package main

import (
	"context"
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"weibogroup/internal/archive"
	"weibogroup/internal/workerconfig"
)

func run(ctx context.Context, path string) error {
	cfg, err := workerconfig.LoadApplication(path)
	if err != nil {
		return err
	}
	db, err := archive.Open(ctx, cfg.DatabaseURL, "migrate", nil)
	if err != nil {
		return err
	}
	err = db.SQL.Close()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return err
}

func main() {
	path := flag.String("config", "", "application configuration path")
	flag.Parse()
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	err := run(ctx, *path)
	stop()
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
}
