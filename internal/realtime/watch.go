package realtime

import (
	"context"
	"errors"
	"time"

	"gorm.io/gorm"
	"weibogroup/internal/archive"
)

// WatchGroup delivers an initial PG snapshot, then changes. Hints only wake the
// reader: duplicates, missed Redis messages and reconnects cannot advance its
// state. Redis dialing and reconnecting never block the PG poll.
func (b *Bus) WatchGroup(ctx context.Context, db *gorm.DB, owner, account, group string, interval time.Duration, changed func(archive.GroupState) error) error {
	if interval <= 0 {
		return errors.New("reconciliation interval must be positive")
	}
	wake := make(chan struct{}, 1)
	if b.client != nil {
		subctx, cancel := context.WithCancel(ctx)
		done := make(chan struct{})
		go func() {
			defer close(done)
			b.followHints(subctx, account, group, interval, wake)
		}()
		defer func() { cancel(); <-done }()
	}
	tick := time.NewTicker(interval)
	defer tick.Stop()
	var previous archive.GroupState
	initialized := false
	for {
		next, err := archive.ReadGroupState(ctx, db, owner, account, group)
		if err != nil {
			return err
		}
		if !initialized || previous != next {
			if err := changed(next); err != nil {
				return err
			}
			previous, initialized = next, true
		}
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-tick.C:
		case <-wake:
		}
	}
}

func (b *Bus) followHints(ctx context.Context, account, group string, retry time.Duration, wake chan<- struct{}) {
	notify := func() {
		select {
		case wake <- struct{}{}:
		default:
		}
	}
	for ctx.Err() == nil {
		sub, err := b.Subscribe(ctx)
		if err == nil {
			notify() // Re-read after the first subscription handshake.
			for e := range sub.Events {
				if e.Type == GroupUpdated && e.AccountID == account && e.GroupID == group {
					notify()
				}
			}
			sub.Close()
		}
		select {
		case <-ctx.Done():
			return
		case <-time.After(retry):
		}
	}
}
