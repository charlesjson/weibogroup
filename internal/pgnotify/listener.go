package pgnotify

import (
	"context"
	"log/slog"
	"net/url"
	"os"
	"sync"
	"time"

	"github.com/lib/pq"
	"gorm.io/gorm"
)

const (
	// ChannelAlertEvents is notified whenever new pending rows land in alert_events.
	ChannelAlertEvents = "alert_events_ready"
	// ChannelPushJobs is notified whenever new pending rows land in push_jobs or discord_push_jobs.
	ChannelPushJobs = "push_jobs_ready"
)

// Notify issues a best-effort PostgreSQL pg_notify signal on channel.
// When called with an active transaction db, PostgreSQL delivers the signal
// after COMMIT succeeds. Non-Postgres dialects (such as unit tests) are no-ops.
func Notify(ctx context.Context, db *gorm.DB, channel string) {
	if db == nil || channel == "" {
		return
	}
	if db.Dialector != nil && db.Dialector.Name() != "postgres" {
		return
	}
	if err := db.WithContext(ctx).Exec("SELECT pg_notify(?, '')", channel).Error; err != nil && ctx.Err() == nil {
		slog.Debug("pg_notify failed", "channel", channel, "error", err)
	}
}

func normalizeDSN(dsn, service string) string {
	u, err := url.Parse(dsn)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
		return dsn
	}
	params := u.Query()
	if !params.Has("sslmode") && os.Getenv("PGSSLMODE") == "" {
		params.Set("sslmode", "disable")
	}
	if service != "" && !params.Has("application_name") {
		params.Set("application_name", "weibogroup-"+service+"-listen")
	}
	u.RawQuery = params.Encode()
	return u.String()
}

func signalWake(wake chan<- struct{}) {
	select {
	case wake <- struct{}{}:
	default:
	}
}

// Listen subscribes to a PostgreSQL LISTEN channel and returns a coalescing
// wakeup channel (buffered size 1) along with a cleanup function.
// Callers should always pair Listen with a fallback polling timer in case the
// dedicated connection reconnects or notifications are coalesced.
func Listen(ctx context.Context, dsn, service, channel string) (<-chan struct{}, func()) {
	wake := make(chan struct{}, 1)
	if dsn == "" || channel == "" {
		return wake, func() {}
	}
	norm := normalizeDSN(dsn, service)
	listener := pq.NewListener(norm, time.Second, 30*time.Second, func(ev pq.ListenerEventType, err error) {
		switch ev {
		case pq.ListenerEventConnected, pq.ListenerEventReconnected:
			// Trigger an immediate drain check on (re)connect in case rows arrived while disconnected.
			signalWake(wake)
		case pq.ListenerEventConnectionAttemptFailed:
			if ctx.Err() == nil && err != nil {
				slog.Warn("pg_notify listener connection failed", "channel", channel, "error", err)
			}
		case pq.ListenerEventDisconnected:
			if ctx.Err() == nil && err != nil {
				slog.Warn("pg_notify listener disconnected", "channel", channel, "error", err)
			}
		}
	})
	if err := listener.Listen(channel); err != nil && ctx.Err() == nil {
		slog.Warn("pg_notify LISTEN setup failed; using fallback polling", "channel", channel, "error", err)
	}

	stopCh := make(chan struct{})
	var once sync.Once
	closeFn := func() {
		once.Do(func() {
			close(stopCh)
			_ = listener.Close()
		})
	}

	go func() {
		defer closeFn()
		pingTicker := time.NewTicker(45 * time.Second)
		defer pingTicker.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-stopCh:
				return
			case n, ok := <-listener.Notify:
				if !ok {
					return
				}
				if n != nil {
					signalWake(wake)
				}
			case <-pingTicker.C:
				if err := listener.Ping(); err != nil && ctx.Err() == nil {
					slog.Debug("pg_notify listener ping failed", "channel", channel, "error", err)
				}
			}
		}
	}()

	return wake, closeFn
}

// WaitOrNotify blocks until wake receives a signal, fallback elapses, or ctx is done.
// It returns true if ctx is still active, or false if ctx was cancelled.
func WaitOrNotify(ctx context.Context, wake <-chan struct{}, fallback time.Duration) bool {
	if ctx.Err() != nil {
		return false
	}
	timer := time.NewTimer(fallback)
	defer timer.Stop()
	select {
	case <-ctx.Done():
		return false
	case <-wake:
		return true
	case <-timer.C:
		return true
	}
}
