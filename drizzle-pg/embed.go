// Package migrations embeds the canonical Drizzle migration files for the Go worker.
package migrations

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"embed"
	"encoding/json"
	"fmt"
	"strings"

	"github.com/lib/pq"
)

//go:embed *.sql meta/_journal.json
var files embed.FS

func Apply(ctx context.Context, db *sql.DB) error {
	data, err := files.ReadFile("meta/_journal.json")
	if err != nil {
		return err
	}
	var journal struct {
		Entries []struct {
			Tag  string
			When int64
		}
	}
	if err = json.Unmarshal(data, &journal); err != nil {
		return err
	}
	tx, err := db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	// Same lock as ChatDatabase.open. A transaction lock releases on rollback.
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock($1)", 0x77656962); err != nil {
		return err
	}
	var schema string
	if err = tx.QueryRowContext(ctx, "SELECT current_schema()").Scan(&schema); err != nil {
		return err
	}
	table := pq.QuoteIdentifier(schema) + ".__drizzle_migrations"
	if _, err = tx.ExecContext(ctx, "CREATE TABLE IF NOT EXISTS "+table+" (id serial PRIMARY KEY, hash text NOT NULL, created_at bigint)"); err != nil {
		return err
	}
	var last int64
	if err = tx.QueryRowContext(ctx, "SELECT coalesce(max(created_at),0) FROM "+table).Scan(&last); err != nil {
		return err
	}
	for _, entry := range journal.Entries {
		if entry.When <= last {
			continue
		}
		body, err := files.ReadFile(entry.Tag + ".sql")
		if err != nil {
			return err
		}
		for _, stmt := range strings.Split(string(body), "--> statement-breakpoint") {
			if strings.TrimSpace(stmt) == "" {
				continue
			}
			if _, err = tx.ExecContext(ctx, stmt); err != nil {
				return fmt.Errorf("migration %s: %w", entry.Tag, err)
			}
		}
		hash := fmt.Sprintf("%x", sha256.Sum256(body))
		if _, err = tx.ExecContext(ctx, "INSERT INTO "+table+" (hash,created_at) VALUES ($1,$2)", hash, entry.When); err != nil {
			return err
		}
	}
	return tx.Commit()
}
