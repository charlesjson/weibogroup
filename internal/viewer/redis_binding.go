package viewer

import (
	"context"
	"errors"
	"regexp"
	"weibogroup/internal/workerconfig"
)

type RedisBinding struct {
	Enabled bool   `json:"enabled"`
	RunID   string `json:"runId"`
	DB      int    `json:"db"`
}

var redisRunID = regexp.MustCompile(`(?m)^run_id:([a-f0-9]{40})\r?$`)

// Compare the server and selected DB, not URL spelling, credentials or DNS
// aliases. INFO and CLIENT INFO use one actual connection after SELECT.
func InspectRedisBinding(ctx context.Context, cfg workerconfig.Application) (*RedisBinding, error) {
	binding := &RedisBinding{}
	if cfg.RedisURL == "" {
		return binding, nil
	}
	m := newMediaProxy()
	if err := m.configureCache(cfg); err != nil {
		return nil, err
	}
	defer m.cache.Close()
	conn := m.cache.Conn()
	defer conn.Close()
	info, err := conn.Info(ctx, "server").Result()
	if err != nil {
		return nil, errors.New("Redis instance cannot be verified")
	}
	match := redisRunID.FindStringSubmatch(info)
	if len(match) != 2 {
		return nil, errors.New("Redis server has no usable identity")
	}
	client, err := conn.ClientInfo(ctx).Result()
	if err != nil {
		return nil, errors.New("Redis logical database cannot be verified")
	}
	return &RedisBinding{true, match[1], client.DB}, nil
}
