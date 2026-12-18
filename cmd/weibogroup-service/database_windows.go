package main

import (
	"context"
	"crypto/rand"
	"database/sql"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"

	"github.com/lib/pq"

	"weibogroup/internal/archive"
	"weibogroup/internal/workerconfig"
)

const pgAddress = "127.0.0.1:55432"

func pgTool(name string, args ...string) *exec.Cmd {
	cmd := exec.Command(filepath.Join(installDir, "pgsql", "bin", name+".exe"), args...)
	cmd.Stdout, cmd.Stderr = log.Writer(), log.Writer()
	return cmd
}

func initializeCluster() error {
	if _, err := os.Stat("postgres"); !os.IsNotExist(err) {
		return err
	}
	// Publish the cluster only once initdb finishes. A failed first boot can retry.
	temp, err := os.MkdirTemp(".", "initdb-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(temp)
	if err := os.WriteFile("pg-password", []byte(rand.Text()+"\n"), 0600); err != nil {
		return err
	}
	init := pgTool("initdb", "-D", temp, "-U", "postgres", "--pwfile=pg-password",
		"--auth=scram-sha-256", "--locale=C", "--encoding=UTF8")
	if err := init.Run(); err != nil {
		return fmt.Errorf("initdb: %w", err)
	}
	return os.Rename(temp, "postgres")
}

func startDatabase() error {
	if err := initializeCluster(); err != nil {
		return err
	}
	start := pgTool("pg_ctl", "start", "-w", "-t", "90", "-D", "postgres",
		"-l", "logs/postgres.log", "-o", "-h 127.0.0.1 -p 55432")
	if err := start.Run(); err != nil {
		return fmt.Errorf("pg_ctl start: %w", err)
	}
	return nil
}

func stopDatabase() {
	if err := pgTool("pg_ctl", "stop", "-w", "-t", "60", "-D", "postgres", "-m", "fast").Run(); err != nil {
		log.Printf("pg_ctl stop: %v", err)
	}
}

func prepareDatabase(ctx context.Context) (workerconfig.Application, error) {
	if _, err := os.Stat("config.yaml"); os.IsNotExist(err) {
		if err := bootstrap(ctx); err != nil {
			return workerconfig.Application{}, err
		}
	} else if err != nil {
		return workerconfig.Application{}, err
	}
	cfg, err := workerconfig.LoadApplication("config.yaml")
	if err != nil {
		return cfg, err
	}
	db, err := archive.Open(ctx, cfg.DatabaseURL, "migrate", nil)
	if err != nil {
		return cfg, fmt.Errorf("migrations: %w", err)
	}
	return cfg, db.SQL.Close()
}

// Only the initial provisioning connection needs permission to install pgvector.
func bootstrap(ctx context.Context) error {
	raw, err := os.ReadFile("pg-password")
	if err != nil {
		return err
	}
	base := "postgres://postgres:" + strings.TrimSpace(string(raw)) + "@" + pgAddress
	admin, err := sql.Open("postgres", base+"/postgres?sslmode=disable")
	if err != nil {
		return err
	}
	defer admin.Close()
	password := rand.Text()
	var role, database bool
	err = admin.QueryRowContext(ctx, "SELECT EXISTS(SELECT FROM pg_roles WHERE rolname='weibogroup'), EXISTS(SELECT FROM pg_database WHERE datname='weibogroup')").Scan(&role, &database)
	if err != nil {
		return err
	}
	command := "CREATE ROLE weibogroup LOGIN PASSWORD "
	if role {
		command = "ALTER ROLE weibogroup LOGIN PASSWORD "
	}
	if _, err = admin.ExecContext(ctx, command+pq.QuoteLiteral(password)); err != nil {
		return err
	}
	if !database {
		if _, err = admin.ExecContext(ctx, "CREATE DATABASE weibogroup OWNER weibogroup"); err != nil {
			return err
		}
	}
	target, err := sql.Open("postgres", base+"/weibogroup?sslmode=disable")
	if err != nil {
		return err
	}
	defer target.Close()
	if _, err = target.ExecContext(ctx, "CREATE EXTENSION IF NOT EXISTS vector; CREATE EXTENSION IF NOT EXISTS pg_trgm"); err != nil {
		return err
	}
	config := fmt.Sprintf("databaseUrl: postgres://weibogroup:%s@%s/weibogroup?sslmode=disable\n"+
		"webHost: 127.0.0.1\nwebPort: 8787\n# publicBaseUrl: http://192.168.1.10:8787/\ntimezone: Asia/Shanghai\n"+
		"registrationEnabled: false\nllm:\n  protocol: responses\n", password, pgAddress)
	if err = os.WriteFile("config.new", []byte(config), 0600); err != nil {
		return err
	}
	return os.Rename("config.new", "config.yaml")
}
