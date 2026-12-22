package pgnotify

import (
	"context"
	"log/slog"
	"net/url"
	"os"
	"sync"
	"sync/atomic"
	"time"

	"github.com/lib/pq"
	"gorm.io/gorm"
)

const (
	// ChannelAlertEvents is notified whenever new pending rows land in alert_events.
	ChannelAlertEvents = "alert_events_ready"
	// ChannelPushJobs is notified whenever new pending rows land in push_jobs or discord_push_jobs.
	ChannelPushJobs = "push_jobs_ready"
	// ChannelMonitorRules is notified whenever monitor_rules are created, updated, toggled, or deleted.
	ChannelMonitorRules = "monitor_rules_changed"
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
	wake, _, closeFn := ListenWithStatus(ctx, dsn, service, channel)
	return wake, closeFn
}

// ListenWithStatus subscribes to a PostgreSQL LISTEN channel and returns a coalescing
// wakeup channel (buffered size 1), a connection-health predicate (true when the
// dedicated LISTEN session is connected), and a cleanup function.
func ListenWithStatus(ctx context.Context, dsn, service, channel string) (<-chan struct{}, func() bool, func()) {
	wake := make(chan struct{}, 1)
	var connected atomic.Bool
	isConnected := func() bool { return connected.Load() }
	if dsn == "" || channel == "" {
		return wake, isConnected, func() {}
	}
	norm := normalizeDSN(dsn, service)
	listener := pq.NewListener(norm, time.Second, 30*time.Second, func(ev pq.ListenerEventType, err error) {
		switch ev {
		case pq.ListenerEventConnected, pq.ListenerEventReconnected:
			connected.Store(true)
			// Trigger an immediate drain check on (re)connect in case rows arrived while disconnected.
			signalWake(wake)
		case pq.ListenerEventConnectionAttemptFailed:
			connected.Store(false)
			if ctx.Err() == nil && err != nil {
				slog.Warn("pg_notify listener connection failed", "channel", channel, "error", err)
			}
		case pq.ListenerEventDisconnected:
			connected.Store(false)
			if ctx.Err() == nil && err != nil {
				slog.Warn("pg_notify listener disconnected", "channel", channel, "error", err)
			}
		}
	})
	if err := listener.Listen(channel); err != nil && ctx.Err() == nil {
		connected.Store(false)
		slog.Warn("pg_notify LISTEN setup failed; using fallback polling", "channel", channel, "error", err)
	}

	stopCh := make(chan struct{})
	var once sync.Once
	closeFn := func() {
		once.Do(func() {
			connected.Store(false)
			close(stopCh)
			_ = listener.Close()
		})
	}

	go func() {
		defer closeFn()
		pingTicker := time.NewTicker(15 * time.Second)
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
					connected.Store(false)
					slog.Debug("pg_notify listener ping failed", "channel", channel, "error", err)
				}
			}
		}
	}()

	return wake, isConnected, closeFn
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

// WaitOrNotifyAdaptive blocks until wake receives a signal, the adaptive fallback
// elapses, or ctx is done. It uses healthyFallback when isConnected reports true
// and disconnectedFallback otherwise.
func WaitOrNotifyAdaptive(
	ctx context.Context,
	wake <-chan struct{},
	isConnected func() bool,
	healthyFallback, disconnectedFallback time.Duration,
) bool {
	fallback := disconnectedFallback
	if isConnected != nil && isConnected() {
		fallback = healthyFallback
	}
	if fallback <= 0 && healthyFallback > 0 {
		fallback = healthyFallback
	}
	return WaitOrNotify(ctx, wake, fallback)
}
