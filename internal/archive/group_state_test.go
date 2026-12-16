package archive

import (
	"context"
	"database/sql"
	"os"
	"strings"
	"testing"

	_ "github.com/lib/pq"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	migrations "weibogroup/drizzle-pg"
	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
)

func openArchiveTestDB(t *testing.T) (*sql.DB, *gorm.DB) {
	t.Helper()
	dsn := os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("WEIBO_CHAT_TEST_DATABASE_URL not set; skipping PostgreSQL archive test")
	}
	adminDB, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatalf("open postgres: %v", err)
	}
	schema := "arch_test_" + strings.Map(func(r rune) rune {
		if (r >= 'a' && r <= 'z') || (r >= '0' && r <= '9') || r == '_' {
			return r
		}
		return '_'
	}, strings.ToLower(t.Name()))
	if len(schema) > 48 {
		schema = schema[:48]
	}
	ctx := context.Background()
	_, _ = adminDB.ExecContext(ctx, `CREATE EXTENSION IF NOT EXISTS pg_trgm WITH SCHEMA public`)
	_, _ = adminDB.ExecContext(ctx, `CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public`)
	_, _ = adminDB.ExecContext(ctx, `DROP SCHEMA IF EXISTS "`+schema+`" CASCADE`)
	if _, err := adminDB.ExecContext(ctx, `CREATE SCHEMA "`+schema+`"`); err != nil {
		adminDB.Close()
		t.Fatalf("create schema: %v", err)
	}
	adminDB.Close()

	sep := "?"
	if strings.Contains(dsn, "?") {
		sep = "&"
	}
	db, err := sql.Open("postgres", dsn+sep+"search_path="+schema+",public")
	if err != nil {
		t.Fatalf("open schema db: %v", err)
	}
	if err := migrations.Apply(ctx, db); err != nil {
		db.Close()
		t.Fatalf("apply migrations: %v", err)
	}
	orm, err := workerconfig.OpenGorm(db)
	if err != nil {
		db.Close()
		t.Fatalf("open gorm: %v", err)
	}
	t.Cleanup(func() {
		db.Close()
		a2, err := sql.Open("postgres", dsn)
		if err == nil {
			_, _ = a2.ExecContext(context.Background(), `DROP SCHEMA IF EXISTS "`+schema+`" CASCADE`)
			a2.Close()
		}
	})
	return db, orm
}

func TestReadGroupStateAndVerifySchemaReady(t *testing.T) {
	_, orm := openArchiveTestDB(t)
	ctx := context.Background()

	if err := verifySchemaReady(ctx, orm); err != nil {
		t.Fatalf("verifySchemaReady failed: %v", err)
	}

	missing, err := ReadGroupState(ctx, orm, "legacy-owner", "acc-missing", "grp-missing")
	if err != nil {
		t.Fatalf("ReadGroupState missing: %v", err)
	}
	if missing.Found {
		t.Fatalf("expected Found=false for missing group, got %+v", missing)
	}

	if err := orm.WithContext(ctx).Clauses(clause.OnConflict{DoNothing: true}).Create(&models.Account{
		AccountID:   "acc-arch-1",
		OwnerUserID: "legacy-owner",
		ProfileDir:  t.TempDir(),
		Enabled:     1,
		UpdatedAt:   1,
	}).Error; err != nil {
		t.Fatalf("seed account: %v", err)
	}
	if err := orm.WithContext(ctx).Create(&models.Group{
		AccountID:     "acc-arch-1",
		GroupID:       "grp-arch-1",
		Name:          "Archive Test Group",
		Tracked:       1,
		QuoteRevision: 5,
		UpdatedAt:     1,
	}).Error; err != nil {
		t.Fatalf("seed group: %v", err)
	}
	t1 := int64(1700000100)
	t2 := int64(1700000200)
	c1 := "first"
	c2 := "second"
	for _, msg := range []models.Message{
		{AccountID: "acc-arch-1", GroupID: "grp-arch-1", MessageID: "100", MessageTime: &t1, Content: &c1, MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: 1, UpdatedAt: 1},
		{AccountID: "acc-arch-1", GroupID: "grp-arch-1", MessageID: "200", MessageTime: &t2, Content: &c2, MessageKind: "user_message", Source: "latest-poll", RawJSON: []byte("{}"), InsertedAt: 1, UpdatedAt: 1},
	} {
		if err := orm.WithContext(ctx).Create(&msg).Error; err != nil {
			t.Fatalf("seed message %s: %v", msg.MessageID, err)
		}
	}

	state, err := ReadGroupState(ctx, orm, "legacy-owner", "acc-arch-1", "grp-arch-1")
	if err != nil {
		t.Fatalf("ReadGroupState populated: %v", err)
	}
	if !state.Found || state.QuoteRevision != 5 || state.NewestMessageID.String != "200" || state.LastMessageTime.Int64 != t2 || state.TailSignature == "" {
		t.Fatalf("unexpected group state: %+v", state)
	}

	// Verify transactional snapshot visibility and foreign-owner isolation.
	if err := orm.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Model(&models.Group{}).Where("account_id = ? AND group_id = ?", "acc-arch-1", "grp-arch-1").Update("quote_revision", 42).Error; err != nil {
			return err
		}
		txState, err := ReadGroupState(ctx, tx, "legacy-owner", "acc-arch-1", "grp-arch-1")
		if err != nil {
			return err
		}
		if !txState.Found || txState.QuoteRevision != 42 {
			t.Fatalf("expected uncommitted quote_revision=42 on tx, got %+v", txState)
		}
		foreign, err := ReadGroupState(ctx, tx, "other-owner", "acc-arch-1", "grp-arch-1")
		if err != nil {
			return err
		}
		if foreign.Found {
			t.Fatalf("foreign owner observed group: %+v", foreign)
		}
		return nil
	}); err != nil {
		t.Fatalf("tx check failed: %v", err)
	}
}
