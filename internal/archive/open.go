// Package archive opens the PostgreSQL archive shared by the TS and Go services.
package archive

import (
	"context"
	"database/sql"
	"fmt"
	"os"
	"strings"
	"time"

	"gorm.io/gorm"

	migrations "weibogroup/drizzle-pg"
	"weibogroup/internal/workerconfig"
)

type Database struct {
	SQL *sql.DB
	ORM *gorm.DB
}

// Open returns one pool shared by SQL and GORM after the embedded migrations
// commit. Long-running workers supply onRetry to retain their two-second
// migration retry loop. A nil callback returns the first failure to the caller.
func Open(ctx context.Context, dsn, service string, onRetry func(error)) (*Database, error) {
	pool, detach, err := workerconfig.OpenStartupPool(ctx, dsn, service)
	if err != nil {
		return nil, err
	}
	orm, err := workerconfig.OpenGorm(pool)
	if err == nil {
		err = applyMigrations(ctx, pool, orm, onRetry)
	}
	detach()
	if ctx.Err() != nil {
		err = ctx.Err()
	}
	if err != nil {
		pool.Close()
		return nil, err
	}
	return &Database{SQL: pool, ORM: orm}, nil
}

func shouldSkipMigrations() bool {
	switch strings.ToLower(strings.TrimSpace(os.Getenv("WEIBO_SKIP_MIGRATIONS"))) {
	case "1", "true", "yes":
		return true
	default:
		return false
	}
}

func verifySchemaReady(ctx context.Context, orm *gorm.DB) error {
	var res struct {
		MsgTbl  sql.NullString `gorm:"column:msg_tbl"`
		AcctTbl sql.NullString `gorm:"column:acct_tbl"`
		UserTbl sql.NullString `gorm:"column:user_tbl"`
	}
	err := orm.WithContext(ctx).
		Table("pg_catalog.pg_database").
		Where("datname = current_database()").
		Select("to_regclass('public.messages')::text AS msg_tbl, to_regclass('public.accounts')::text AS acct_tbl, to_regclass('public.app_users')::text AS user_tbl").
		Scan(&res).Error
	if err != nil {
		return fmt.Errorf("schema readiness check failed: %w", err)
	}
	if !res.MsgTbl.Valid || !res.AcctTbl.Valid || !res.UserTbl.Valid {
		return fmt.Errorf("WEIBO_SKIP_MIGRATIONS is set, but database lacks canonical schema tables (messages=%v accounts=%v app_users=%v)", res.MsgTbl.String, res.AcctTbl.String, res.UserTbl.String)
	}
	return nil
}

func applyMigrations(ctx context.Context, pool *sql.DB, orm *gorm.DB, onRetry func(error)) error {
	if shouldSkipMigrations() {
		return verifySchemaReady(ctx, orm)
	}
	for {
		err := migrations.Apply(ctx, pool)
		if err == nil || ctx.Err() != nil || onRetry == nil {
			return err
		}
		onRetry(err)
		select {
		case <-ctx.Done():
			return ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
}
