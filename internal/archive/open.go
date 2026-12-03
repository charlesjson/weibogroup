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
	pool, err := workerconfig.OpenDB(dsn, service)
	if err != nil {
		return nil, err
	}
	for {
		err = migrations.Apply(ctx, pool)
		if err == nil {
			break
		}
		if ctx.Err() != nil || onRetry == nil {
			pool.Close()
			return nil, err
		}
		onRetry(err)
		select {
		case <-ctx.Done():
			pool.Close()
			return nil, ctx.Err()
		case <-time.After(2 * time.Second):
		}
	}
	orm, err := workerconfig.OpenGorm(pool)
	if err != nil {
		pool.Close()
		return nil, err
	}
	return &Database{SQL: pool, ORM: orm}, nil
}
