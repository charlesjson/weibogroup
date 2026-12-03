// Package archive opens the PostgreSQL archive shared by the TS and Go services.
package archive

import (
	"context"
	"database/sql"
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
	var orm *gorm.DB
	err = applyMigrations(ctx, pool, onRetry)
	if err == nil {
		orm, err = workerconfig.OpenGorm(pool)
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

func applyMigrations(ctx context.Context, pool *sql.DB, onRetry func(error)) error {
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
