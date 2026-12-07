package archive

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"io"
	"strings"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

type recordedQuery struct {
	SQL string
}

type mockConn struct{ queries *[]recordedQuery }
type mockTx struct{}

func (mockTx) Commit() error                                            { return nil }
func (mockTx) Rollback() error                                          { return nil }
func (c *mockConn) Prepare(string) (driver.Stmt, error)                 { return nil, nil }
func (c *mockConn) Close() error                                        { return nil }
func (c *mockConn) Begin() (driver.Tx, error)                           { return mockTx{}, nil }
func (c *mockConn) BeginTx(context.Context, driver.TxOptions) (driver.Tx, error) { return mockTx{}, nil }
func (c *mockConn) ExecContext(_ context.Context, q string, _ []driver.NamedValue) (driver.Result, error) {
	*c.queries = append(*c.queries, recordedQuery{SQL: q})
	return driver.RowsAffected(1), nil
}
func (c *mockConn) QueryContext(_ context.Context, q string, _ []driver.NamedValue) (driver.Rows, error) {
	*c.queries = append(*c.queries, recordedQuery{SQL: q})
	if strings.Contains(q, "to_regclass") {
		return &mockRows{
			cols: []string{"msg_tbl", "acct_tbl", "user_tbl"},
			data: [][]driver.Value{{"messages", "accounts", "app_users"}},
		}, nil
	}
	return &mockRows{}, nil
}

type mockRows struct {
	cols []string
	data [][]driver.Value
	idx  int
}

func (r *mockRows) Columns() []string { return r.cols }
func (r *mockRows) Close() error      { return nil }
func (r *mockRows) Next(dest []driver.Value) error {
	if r.idx >= len(r.data) {
		return io.EOF
	}
	copy(dest, r.data[r.idx])
	r.idx++
	return nil
}

type mockConnector struct{ queries *[]recordedQuery }

func (mc *mockConnector) Connect(context.Context) (driver.Conn, error) {
	return &mockConn{queries: mc.queries}, nil
}
func (mc *mockConnector) Driver() driver.Driver { return nil }

func TestArchiveORMQueries(t *testing.T) {
	var queries []recordedQuery
	db := sql.OpenDB(&mockConnector{queries: &queries})
	defer db.Close()

	orm, err := gorm.Open(postgres.New(postgres.Config{
		Conn:                 db,
		PreferSimpleProtocol: true,
	}), &gorm.Config{
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open gorm: %v", err)
	}

	ctx := context.Background()
	if err := verifySchemaReady(ctx, orm); err != nil {
		t.Fatalf("verifySchemaReady: %v", err)
	}
	if _, err := ReadGroupState(ctx, orm, "owner-1", "acc-1", "grp-1"); err != nil {
		t.Fatalf("ReadGroupState: %v", err)
	}

	if len(queries) != 2 {
		t.Fatalf("expected 2 queries, got %d", len(queries))
	}
	if strings.Contains(queries[0].SQL, `(SELECT 1) AS _`) || !strings.Contains(queries[0].SQL, `FROM "pg_catalog"."pg_database"`) {
		t.Fatalf("unexpected verifySchemaReady SQL: %s", queries[0].SQL)
	}
	if !strings.Contains(queries[1].SQL, `FROM "groups"`) || !strings.Contains(queries[1].SQL, `LEFT JOIN LATERAL (SELECT messages.message_id`) {
		t.Fatalf("unexpected ReadGroupState SQL: %s", queries[1].SQL)
	}
}
