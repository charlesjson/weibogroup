// Package realtime carries transient archive notifications. PostgreSQL remains
// authoritative; Redis Pub/Sub does not retain or acknowledge messages.
package realtime

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/redis/go-redis/v9"
	"weibogroup/internal/workerconfig"
)

const (
	GroupUpdated      = "group-updated"
	HistoryJobUpdated = "history-job-updated"
	AccountStatus     = "account-status"
)

// Pointers distinguish an absent field from an explicit zero, false or empty
// string. MIDs never pass through a JSON number.
type Event struct {
	Type            string  `json:"type"`
	AccountID       string  `json:"accountId"`
	GroupID         string  `json:"groupId,omitempty"`
	NewestMessageID *string `json:"newestMessageId,omitempty"`
	LastMessageTime *int64  `json:"lastMessageTime,omitempty"`
	Source          *string `json:"source,omitempty"`
	ID              *int64  `json:"id,omitempty"`
	Status          string  `json:"status,omitempty"`
	FetchedCount    *int64  `json:"fetchedCount,omitempty"`
	SavedCount      *int64  `json:"savedCount,omitempty"`
	Exhausted       *bool   `json:"exhausted,omitempty"`
	CursorMID       *string `json:"cursorMid,omitempty"`
	Error           *string `json:"error,omitempty"`
	Online          *bool   `json:"online,omitempty"`
	SessionStatus   string  `json:"sessionStatus,omitempty"`
}

func (e Event) valid() bool {
	if e.AccountID == "" {
		return false
	}
	switch e.Type {
	case GroupUpdated:
		return e.GroupID != ""
	case HistoryJobUpdated:
		return e.GroupID != "" && e.ID != nil && e.Status != ""
	case AccountStatus:
		return e.Online != nil
	default:
		return false
	}
}

type Bus struct {
	client  *redis.Client
	channel string
	timeout time.Duration
}

// New does not require Redis to be online at startup. With no redisUrl,
// publishing is disabled and group observers use only their PG reconciliation.
func New(cfg workerconfig.Application) (*Bus, error) {
	b := &Bus{channel: cfg.RedisChannel, timeout: time.Duration(cfg.RedisConnectTimeoutMS * float64(time.Millisecond))}
	if cfg.RedisURL == "" {
		return b, nil
	}
	opt, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		return nil, errors.New("invalid redisUrl")
	}
	if b.timeout <= 0 {
		b.timeout = time.Millisecond
	}
	opt.DialTimeout = b.timeout
	opt.ContextTimeoutEnabled = true
	opt.MaxRetries = -1
	b.client = redis.NewClient(opt)
	return b, nil
}

func (b *Bus) Close() error {
	if b.client == nil {
		return nil
	}
	return b.client.Close()
}

func (b *Bus) Publish(ctx context.Context, event Event) error {
	if !event.valid() {
		return errors.New("invalid realtime event")
	}
	if b.client == nil {
		return nil
	}
	data, err := json.Marshal(event)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, b.timeout)
	defer cancel()
	return b.client.Publish(ctx, b.channel, data).Err()
}

type Subscription struct {
	Events <-chan Event
	// Ready signals a confirmed initial subscription or re-subscription. Multiple
	// confirmations can coalesce; consumers should read the current PG state.
	Ready  <-chan struct{}
	cancel context.CancelFunc
	done   <-chan struct{}
}

// Close removes the Redis subscription and waits until Events is closed.
// Canceling the context passed to Subscribe has the same effect.
func (s *Subscription) Close() { s.cancel(); <-s.done }

func (b *Bus) Subscribe(ctx context.Context) (*Subscription, error) {
	if b.client == nil {
		return nil, errors.New("redisUrl is not configured")
	}
	start, cancel := context.WithTimeout(ctx, b.timeout)
	defer cancel()
	sub := b.client.Subscribe(start, b.channel)
	reply, err := sub.ReceiveTimeout(start, b.timeout)
	if err != nil {
		sub.Close()
		return nil, err
	}
	ack, ok := reply.(*redis.Subscription)
	if !ok || ack.Kind != "subscribe" || ack.Channel != b.channel {
		sub.Close()
		return nil, errors.New("Redis did not acknowledge subscription")
	}
	lifetime, stop := context.WithCancel(ctx)
	events := make(chan Event)
	ready := make(chan struct{}, 1)
	ready <- struct{}{}
	done := make(chan struct{})
	go func() {
		defer close(done)
		defer close(events)
		defer close(ready)
		defer sub.Close()
		defer stop()
		messages := sub.ChannelWithSubscriptions()
		for {
			select {
			case <-lifetime.Done():
				return
			case item, ok := <-messages:
				if !ok {
					return
				}
				if ack, ok := item.(*redis.Subscription); ok {
					if ack.Kind == "subscribe" && ack.Channel == b.channel {
						select {
						case ready <- struct{}{}:
						default:
						}
					}
					continue
				}
				msg, ok := item.(*redis.Message)
				if !ok {
					continue
				}
				var e Event
				if msg.Channel != b.channel || json.Unmarshal([]byte(msg.Payload), &e) != nil || !e.valid() {
					continue
				}
				select {
				case events <- e:
				case <-lifetime.Done():
					return
				}
			}
		}
	}()
	return &Subscription{Events: events, Ready: ready, cancel: stop, done: done}, nil
}
