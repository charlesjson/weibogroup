package main

import (
	"context"
	"errors"
	"net"
	"net/url"
	"os"
	"strings"
	"time"

	"gopkg.in/yaml.v3"
)

type config struct {
	DatabaseURL string `yaml:"databaseUrl"`
	Timezone    string `yaml:"timezone"`
}

func loadConfig() (config, error) {
	cfg := config{}
	path := os.Getenv("WEIBO_CHAT_CONFIG")
	if path == "" && os.Getenv("WEIBO_CHAT_DB_URL") == "" {
		for _, candidate := range []string{"config/config.yaml", "config.yaml"} {
			if _, err := os.Stat(candidate); err == nil {
				path = candidate
				break
			}
		}
	}
	if path != "" {
		b, err := os.ReadFile(path)
		if err != nil {
			return cfg, errors.New("cannot read matcher configuration")
		}
		if err = yaml.Unmarshal(b, &cfg); err != nil {
			return cfg, errors.New("invalid matcher configuration")
		}
	}
	if os.Getenv("WEIBOGROUP_LAZYCAT_MATCHER") == "1" {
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
		cfg.DatabaseURL = "postgres://postgres:postgres@localhost:5432/weibogroup"
	}
	cfg.Timezone = strings.TrimSpace(cfg.Timezone)
	if cfg.Timezone == "" {
		cfg.Timezone = "Asia/Shanghai"
	}
	return cfg, nil
}

func waitForConfig(ctx context.Context) error {
	if os.Getenv("WEIBOGROUP_LAZYCAT_MATCHER") != "1" {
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
