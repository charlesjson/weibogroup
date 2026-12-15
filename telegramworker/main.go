package main

import (
	"context"
	"errors"
	"fmt"
	"google.golang.org/grpc"
	"google.golang.org/grpc/credentials/insecure"
	"log/slog"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"time"
	_ "time/tzdata"
	"weibogroup/internal/archive"
	"weibogroup/internal/pgnotify"
	"weibogroup/internal/workerconfig"
)

func run(ctx context.Context) error {
	const flag = "WEIBOGROUP_LAZYCAT_TELEGRAM"
	if err := workerconfig.Wait(ctx, flag); err != nil {
		return err
	}
	cfg, err := workerconfig.Load(flag)
	if err != nil {
		return err
	}
	zone, err := time.LoadLocation(cfg.Timezone)
	if err != nil {
		return errors.New("invalid Telegram timezone")
	}
	base := os.Getenv("WEIBOGROUP_PUBLIC_BASE_URL")
	if base == "" {
		base = cfg.PublicBaseURL
	}
	if base == "" {
		port := cfg.WebPort
		if port == 0 {
			port = 8787
		}
		base = fmt.Sprintf("http://localhost:%d", port)
	}
	link, err := url.Parse(base)
	if err != nil || link.Host == "" || link.User != nil || (link.Scheme != "http" && link.Scheme != "https") || link.RawQuery != "" || link.Fragment != "" {
		return errors.New("invalid publicBaseUrl")
	}
	if !strings.HasSuffix(link.Path, "/") {
		link.Path += "/"
	}
	opened, err := archive.Open(ctx, cfg.DatabaseURL, "telegram-worker", func(error) { slog.Warn("waiting for database migrations") })
	if err != nil {
		return err
	}
	defer opened.SQL.Close()
	socket := os.Getenv("AI_ANALYSIS_SOCKET")
	if socket == "" {
		socket = "./data/analysis-rpc/service.sock"
	}
	socket, err = filepath.Abs(socket)
	if err != nil {
		return err
	}
	rpc, err := grpc.NewClient("unix:"+socket, grpc.WithTransportCredentials(insecure.NewCredentials()))
	if err != nil {
		return err
	}
	defer rpc.Close()
	w := &worker{db: opened.ORM, zone: zone, publicURL: link, analysis: rpc}
	defer w.closeIdleClients()
	wakeSrc, closePushListener := pgnotify.Listen(ctx, cfg.DatabaseURL, "telegram-worker", pgnotify.ChannelPushJobs)
	defer closePushListener()
	wakeTelegram := make(chan struct{}, 1)
	wakeDiscord := make(chan struct{}, 1)
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-ctx.Done():
				return
			case _, ok := <-wakeSrc:
				if !ok {
					return
				}
				select {
				case wakeTelegram <- struct{}{}:
				default:
				}
				select {
				case wakeDiscord <- struct{}{}:
				default:
				}
			}
		}
	}()
	type queueSpec struct {
		q    queue
		wake <-chan struct{}
	}
	for _, item := range []queueSpec{
		{q: pushes, wake: wakeTelegram},
		{q: publications, wake: nil},
		{q: discordPushes, wake: wakeDiscord},
	} {
		wg.Add(1)
		go func(q queue, wake <-chan struct{}) {
			defer wg.Done()
			for ctx.Err() == nil {
				if err := w.drain(ctx, q); err != nil && ctx.Err() == nil {
					slog.Warn("Notification queue processing failed", "platform", q.platform, "queue", q.table, "error", err)
				}
				if wake != nil {
					pgnotify.WaitOrNotify(ctx, wake, 2*time.Second)
				} else {
					pause(ctx, 2*time.Second)
				}
			}
		}(item.q, item.wake)
	}
	wg.Add(1)
	go func() {
		defer wg.Done()
		w.discordSupervisors(ctx)
	}()
	w.pollers(ctx)
	wg.Wait()
	return nil
}
func main() {
	out, closeLog := workerconfig.OpenServiceLog("telegram-worker.log", os.Stdout, "")
	defer closeLog()
	slog.SetDefault(slog.New(slog.NewJSONHandler(out, nil)))
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if err := run(ctx); err != nil && ctx.Err() == nil {
		slog.Error("Telegram worker startup failed", "error", err)
		os.Exit(1)
	}
}
