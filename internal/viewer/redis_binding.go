package viewer

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/redis/go-redis/v9"
	"gorm.io/gorm"
	"os"
	"reflect"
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
	return inspectRedisConnection(ctx, conn)
}
func inspectRedisConnection(ctx context.Context, conn *redis.Conn) (*RedisBinding, error) {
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

const ApprovedStoreQuery = `select jsonb_build_array(inet_server_addr()::text, inet_server_port(),
 current_database(), (select oid from pg_database where datname=current_database()),
 session_user, current_user, current_setting('search_path'), current_schemas(false),
 'accounts'::regclass::oid, 'viewer_account_instances'::regclass::oid,
 c.oid, n.nspname) as target, (select count(*) from viewer_account_purges where not settled) as unsettled
 from pg_class c join pg_namespace n on n.oid=c.relnamespace
 where c.oid='viewer_account_purges'::regclass`

type storeApproval struct {
	Original struct {
		Target json.RawMessage `json:"target"`
		Redis  *RedisBinding   `json:"redis"`
	} `json:"original"`
}

func readStoreApproval() (*storeApproval, error) {
	path := os.Getenv("WG_HANDOFF_APPROVAL_FILE")
	if path == "" {
		return nil, nil
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, errors.New("store approval unavailable")
	}
	var approved storeApproval
	if json.Unmarshal(data, &approved) != nil || approved.Original.Redis == nil || len(approved.Original.Target) == 0 {
		return nil, errors.New("invalid store approval")
	}
	return &approved, nil
}
func checkApprovedPG(ctx context.Context, orm *gorm.DB) error {
	approved, err := readStoreApproval()
	if err != nil || approved == nil {
		return err
	}
	type approvedRow struct {
		Target json.RawMessage `gorm:"column:target"`
	}
	var row approvedRow
	err = orm.WithContext(ctx).
		Table("pg_class AS c").
		Joins("JOIN pg_namespace n ON n.oid = c.relnamespace").
		Where("c.oid = 'viewer_account_purges'::regclass").
		Select("jsonb_build_array(inet_server_addr()::text, inet_server_port(), current_database(), (select oid from pg_database where datname=current_database()), session_user, current_user, current_setting('search_path'), current_schemas(false), 'accounts'::regclass::oid, 'viewer_account_instances'::regclass::oid, c.oid, n.nspname) as target").
		Take(&row).Error
	if err != nil {
		return errors.New("execution PG identity unavailable")
	}
	var a, b []any
	if json.Unmarshal(row.Target, &a) != nil || json.Unmarshal(approved.Original.Target, &b) != nil || len(a) != 12 || !reflect.DeepEqual(a, b) {
		return errors.New("execution PG identity differs from approval")
	}
	return nil
}
