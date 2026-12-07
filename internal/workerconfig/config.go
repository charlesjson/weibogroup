package workerconfig

import (
	"context"
	"database/sql"
	"errors"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"

	"github.com/lib/pq"
	"gopkg.in/yaml.v3"
)

type Config struct {
	DatabaseURL   string `yaml:"databaseUrl" json:"databaseUrl"`
	PublicBaseURL string `yaml:"publicBaseUrl" json:"publicBaseUrl"`
	WebPort       int    `yaml:"webPort" json:"webPort"`
	Timezone      string `yaml:"timezone" json:"timezone"`
}

var configPaths = [...]string{"config/config.yaml", "config.yaml"}

const defaultDatabaseURL = "postgres://postgres:postgres@localhost:5432/weibogroup"
const defaultTimezone = "Asia/Shanghai"

func Load(lazyFlag string) (Config, error) {
	cfg := Config{}
	path := os.Getenv("WEIBO_CHAT_CONFIG")
	if path == "" && os.Getenv("WEIBO_CHAT_DB_URL") == "" {
		for _, candidate := range configPaths {
			if _, err := os.Stat(candidate); err == nil {
				path = candidate
				break
			}
		}
	}
	if path != "" {
		b, err := os.ReadFile(path)
		if err != nil {
			return cfg, errors.New("cannot read worker configuration")
		}
		if err = yaml.Unmarshal(b, &cfg); err != nil {
			return cfg, errors.New("invalid worker configuration")
		}
	}
	if os.Getenv(lazyFlag) == "1" {
		host := os.Getenv("PGHOST")
		password := os.Getenv("PGPASSWORD")
		if host == "" || password == "" {
			return cfg, errors.New("missing LazyCat PostgreSQL settings")
		}
		dbURL := url.URL{Scheme: "postgresql", Host: net.JoinHostPort(host, "5432"), User: url.UserPassword("postgres", password), Path: "/weibogroup"}
		cfg.DatabaseURL = dbURL.String()
	}
	if cfg.DatabaseURL == "" {
		cfg.DatabaseURL = os.Getenv("WEIBO_CHAT_DB_URL")
	}
	if cfg.DatabaseURL == "" {
		if path == "" {
			return cfg, errors.New("set WEIBO_CHAT_CONFIG or WEIBO_CHAT_DB_URL")
		}
		cfg.DatabaseURL = defaultDatabaseURL
	}
	cfg.Timezone = strings.TrimSpace(cfg.Timezone)
	if cfg.Timezone == "" {
		cfg.Timezone = defaultTimezone
	}
	return cfg, nil
}

func Wait(ctx context.Context, lazyFlag string) error {
	if os.Getenv(lazyFlag) != "1" {
		return nil
	}
	paths := []string{os.Getenv("WEIBO_CHAT_CONFIG")}
	if os.Getenv("WEIBOGROUP_MIGRATION_MODE") != "false" {
		paths = append(paths, "/app/data/.workers-ready")
	}
	for _, path := range paths {
		for {
			_, err := os.Stat(path)
			if err == nil {
				break
			}
			if !os.IsNotExist(err) {
				return err
			}
			select {
			case <-ctx.Done():
				return ctx.Err()
			case <-time.After(time.Second):
			}
		}
	}
	return nil
}

func OpenDB(dsn, service string) (*sql.DB, error) {
	return openPool(dsn, service, nil)
}

func openPool(dsn, service string, dialer pq.Dialer) (*sql.DB, error) {
	u, err := url.Parse(dsn)
	if err != nil || (u.Scheme != "postgres" && u.Scheme != "postgresql") {
		return nil, errors.New("invalid database configuration")
	}
	params := u.Query()
	if !params.Has("sslmode") && os.Getenv("PGSSLMODE") == "" {
		params.Set("sslmode", "disable")
	}
	if !params.Has("application_name") {
		params.Set("application_name", "weibogroup-"+service)
	}
	u.RawQuery = params.Encode()
	connector, err := pq.NewConnector(u.String())
	if err != nil {
		return nil, errors.New("invalid PostgreSQL settings")
	}
	if dialer != nil {
		connector.Dialer(dialer)
	}
	db := sql.OpenDB(connector)
	maxConn, _ := strconv.Atoi(os.Getenv("PG_POOL_MAX"))
	if maxConn <= 0 {
		maxConn = 10
	}
	db.SetMaxOpenConns(maxConn)
	db.SetMaxIdleConns(maxConn)
	db.SetConnMaxIdleTime(5 * time.Minute)
	db.SetConnMaxLifetime(30 * time.Minute)
	return db, nil
}
