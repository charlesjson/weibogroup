package viewer

import (
	"context"
	"errors"
	"math"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"

	"weibogroup/internal/workerconfig"
)

type authWindow struct {
	n     int
	until time.Time
}
type authLimiter struct {
	mu     sync.Mutex
	memory map[string]authWindow
	client *redis.Client
}

func newAuthLimiter(cfg workerconfig.Application) (*authLimiter, error) {
	l := &authLimiter{memory: map[string]authWindow{}}
	if cfg.RedisURL != "" {
		opts, err := redis.ParseURL(cfg.RedisURL)
		if err != nil {
			return nil, errors.New("invalid Redis URL for authentication limiter")
		}
		opts.MaxRetries = -1
		opts.ContextTimeoutEnabled = true
		c := redis.NewClient(opts)
		ctx, cancel := context.WithTimeout(context.Background(), time.Duration(cfg.RedisConnectTimeoutMS)*time.Millisecond)
		defer cancel()
		if c.Ping(ctx).Err() == nil {
			l.client = c
		} else {
			c.Close()
		}
	}
	return l, nil
}

func (l *authLimiter) close() {
	if l.client != nil {
		l.client.Close()
	}
}

func (l *authLimiter) consume(ctx context.Context, key string, limit, seconds int) (int, error) {
	if l.client != nil {
		k := "weibogroup:auth-limit:" + digest(key)
		p := l.client.TxPipeline()
		n := p.Incr(ctx, k)
		p.ExpireNX(ctx, k, time.Duration(seconds)*time.Second)
		ttl := p.TTL(ctx, k)
		if _, err := p.Exec(ctx); err != nil {
			return 0, err
		}
		if n.Val() > int64(limit) {
			return max(1, int(ttl.Val()/time.Second)), nil
		}
		return 0, nil
	}
	l.mu.Lock()
	defer l.mu.Unlock()
	now := time.Now()
	entry, exists := l.memory[key]
	if !exists && len(l.memory) >= 10000 {
		soon := now.Add(time.Hour)
		for k, v := range l.memory {
			if !v.until.After(now) {
				delete(l.memory, k)
			} else if v.until.Before(soon) {
				soon = v.until
			}
		}
		if len(l.memory) >= 10000 {
			return max(1, int(math.Ceil(soon.Sub(now).Seconds()))), nil
		}
	}
	if !entry.until.After(now) {
		entry = authWindow{until: now.Add(time.Duration(seconds) * time.Second)}
	}
	entry.n++
	l.memory[key] = entry
	if entry.n > limit {
		return max(1, int(math.Ceil(entry.until.Sub(now).Seconds()))), nil
	}
	return 0, nil
}

func (l *authLimiter) reset(ctx context.Context, key string) {
	if l.client != nil {
		l.client.Del(ctx, "weibogroup:auth-limit:"+digest(key))
		return
	}
	l.mu.Lock()
	delete(l.memory, key)
	l.mu.Unlock()
}
