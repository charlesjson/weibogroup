package semantic

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"fmt"
	"io"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/logger"
)

type recordedCall struct {
	Query string
	Args  []any
}

type mockHandler func(query string, args []any) (rowsAffected int64, err error)

var (
	mockOnce sync.Once
	mockSeq  atomic.Int64
	mockMu   sync.Mutex
	mockReg  = map[string]mockHandler{}
	mockLog  = map[string][]recordedCall{}
	mockTx   = map[string]int{}
)

type mockDriver struct{}
type mockConn struct{ dsn string }
type mockTxHandle struct{ dsn string }
type mockStmt struct {
	conn  *mockConn
	query string
}
type mockRows struct{}

func (mockDriver) Open(dsn string) (driver.Conn, error) { return &mockConn{dsn: dsn}, nil }
func (c *mockConn) Prepare(query string) (driver.Stmt, error) {
	return &mockStmt{conn: c, query: query}, nil
}
func (c *mockConn) PrepareContext(_ context.Context, query string) (driver.Stmt, error) {
	return &mockStmt{conn: c, query: query}, nil
}
func (c *mockConn) Close() error { return nil }
func (c *mockConn) Begin() (driver.Tx, error) {
	mockMu.Lock()
	mockTx[c.dsn]++
	mockMu.Unlock()
	return mockTxHandle{dsn: c.dsn}, nil
}
func (c *mockConn) BeginTx(_ context.Context, _ driver.TxOptions) (driver.Tx, error) {
	mockMu.Lock()
	mockTx[c.dsn]++
	mockMu.Unlock()
	return mockTxHandle{dsn: c.dsn}, nil
}
func (c *mockConn) ExecContext(_ context.Context, query string, named []driver.NamedValue) (driver.Result, error) {
	args := make([]any, len(named))
	for i, n := range named {
		args[i] = n.Value
	}
	return c.exec(query, args)
}
func (c *mockConn) exec(query string, args []any) (driver.Result, error) {
	mockMu.Lock()
	mockLog[c.dsn] = append(mockLog[c.dsn], recordedCall{Query: query, Args: args})
	h := mockReg[c.dsn]
	mockMu.Unlock()
	if h == nil {
		return driver.RowsAffected(0), nil
	}
	n, err := h(query, args)
	if err != nil {
		return nil, err
	}
	return driver.RowsAffected(n), nil
}
func (t mockTxHandle) Commit() error {
	mockMu.Lock()
	mockTx[t.dsn]--
	mockMu.Unlock()
	return nil
}
func (t mockTxHandle) Rollback() error {
	mockMu.Lock()
	mockTx[t.dsn]--
	mockMu.Unlock()
	return nil
}
func (s *mockStmt) Close() error  { return nil }
func (s *mockStmt) NumInput() int { return -1 }
func (s *mockStmt) Exec(vals []driver.Value) (driver.Result, error) {
	args := make([]any, len(vals))
	for i, v := range vals {
		args[i] = v
	}
	return s.conn.exec(s.query, args)
}
func (s *mockStmt) ExecContext(_ context.Context, named []driver.NamedValue) (driver.Result, error) {
	args := make([]any, len(named))
	for i, n := range named {
		args[i] = n.Value
	}
	return s.conn.exec(s.query, args)
}
func (s *mockStmt) Query(vals []driver.Value) (driver.Rows, error) {
	args := make([]any, len(vals))
	for i, v := range vals {
		args[i] = v
	}
	_, _ = s.conn.exec(s.query, args)
	return mockRows{}, nil
}
func (s *mockStmt) QueryContext(_ context.Context, named []driver.NamedValue) (driver.Rows, error) {
	args := make([]any, len(named))
	for i, n := range named {
		args[i] = n.Value
	}
	_, _ = s.conn.exec(s.query, args)
	return mockRows{}, nil
}
func (mockRows) Columns() []string                            { return nil }
func (mockRows) Close() error                                 { return nil }
func (mockRows) Next([]driver.Value) error                    { return io.EOF }

func openMockSemanticGormDB(t *testing.T, h mockHandler) (*gorm.DB, func() []recordedCall) {
	t.Helper()
	mockOnce.Do(func() {
		sql.Register("semanticmock", mockDriver{})
	})
	dsn := fmt.Sprintf("sem-%d", mockSeq.Add(1))
	mockMu.Lock()
	mockReg[dsn] = h
	mockLog[dsn] = nil
	mockMu.Unlock()
	t.Cleanup(func() {
		mockMu.Lock()
		delete(mockReg, dsn)
		delete(mockLog, dsn)
		delete(mockTx, dsn)
		mockMu.Unlock()
	})
	sqlDB, err := sql.Open("semanticmock", dsn)
	if err != nil {
		t.Fatalf("sql.Open: %v", err)
	}
	t.Cleanup(func() { _ = sqlDB.Close() })
	gdb, err := gorm.Open(postgres.New(postgres.Config{
		Conn:                 sqlDB,
		PreferSimpleProtocol: true,
	}), &gorm.Config{
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("gorm.Open: %v", err)
	}
	return gdb, func() []recordedCall {
		mockMu.Lock()
		defer mockMu.Unlock()
		return append([]recordedCall(nil), mockLog[dsn]...)
	}
}

func TestCompleteBatchAndFailBatchUseGORMTransactionAndGuards(t *testing.T) {
	var callIdx int
	gdb, getCalls := openMockSemanticGormDB(t, func(query string, args []any) (int64, error) {
		callIdx++
		// First item succeeds, second item simulates lease lost (0 rows affected)
		if strings.Contains(query, `status=$`) || strings.Contains(query, `"status"=`) {
			if callIdx == 1 {
				return 1, nil
			}
			if callIdx == 2 {
				return 0, nil
			}
		}
		return 1, nil
	})

	idx := NewIndexer(gdb, Config{Model: "text-embedding-3-small"}, nil)
	idx.owner = "owner-lease-1"
	claimed := []claimedEmbedding{
		{AccountID: "acc1", GroupID: "grp1", MessageID: "m1", SourceRevision: 1, AttemptCount: 0},
		{AccountID: "acc1", GroupID: "grp1", MessageID: "m2", SourceRevision: 2, AttemptCount: 2},
	}

	completed, err := idx.completeBatch(context.Background(), claimed, [][]float64{{0.1, 0.2}, {0.3, 0.4}})
	if err != nil {
		t.Fatalf("completeBatch failed: %v", err)
	}
	if completed != 1 {
		t.Fatalf("completeBatch RowsAffected sum = %d, want 1", completed)
	}

	if err := idx.failBatch(context.Background(), claimed, strings.Repeat("x", 600)); err != nil {
		t.Fatalf("failBatch failed: %v", err)
	}

	calls := getCalls()
	if len(calls) != 4 {
		t.Fatalf("expected 4 UPDATE calls (2 complete + 2 fail), got %d", len(calls))
	}
	for i, c := range calls {
		if !strings.Contains(c.Query, `UPDATE "message_embeddings"`) {
			t.Fatalf("call %d expected GORM UPDATE on message_embeddings, got: %s", i, c.Query)
		}
		for _, guard := range []string{"claim_owner =", "model =", "status =", "source_revision ="} {
			if !strings.Contains(c.Query, guard) {
				t.Fatalf("call %d missing guard %q in query: %s", i, guard, c.Query)
			}
		}
	}
	// Verify failBatch clipped error message to 500 UTF-16 chars and incremented attempt_count
	failCall := calls[3]
	foundClipped := false
	foundAttempt := false
	for _, a := range failCall.Args {
		if s, ok := a.(string); ok && len(s) == 500 {
			foundClipped = true
		}
		if n, ok := a.(int64); ok && n == 3 {
			foundAttempt = true
		}
	}
	if !foundClipped || !foundAttempt {
		t.Fatalf("expected clipped 500-char error and attempt_count=3 in failBatch args, got %#v", failCall.Args)
	}
}

func TestNormalizeEmbeddingInputPreservesSurrogateBoundary(t *testing.T) {
	// '😀' takes 2 UTF-16 code units; clipping to 2 must stop before the surrogate pair
	// rather than emitting a replacement rune U+FFFD.
	got := normalizeEmbeddingInput("  a  😀b ", 4)
	if got != "a 😀" {
		t.Fatalf("normalizeEmbeddingInput(..., 4) = %q, want %q", got, "a 😀")
	}
	got2 := normalizeEmbeddingInput("a😀b", 2)
	if got2 != "a" || strings.ContainsRune(got2, '\uFFFD') {
		t.Fatalf("normalizeEmbeddingInput(\"a😀b\", 2) = %q, want \"a\" without U+FFFD", got2)
	}
}

func TestReconcilePendingWatermarkAndReset(t *testing.T) {
	gdb, getCalls := openMockSemanticGormDB(t, nil)
	idx := NewIndexer(gdb, Config{Enabled: true, APIKey: "k", Model: "m", ReconcileLimit: 10}, nil)

	// 1. Initial reconcile runs full scan (no m.updated_at >= ? filter) and sets watermark.
	if _, err := idx.reconcilePending(context.Background()); err != nil {
		t.Fatalf("first reconcilePending: %v", err)
	}
	// 2. Subsequent reconcile within 1h uses windowed m.updated_at >= ? filter.
	if _, err := idx.reconcilePending(context.Background()); err != nil {
		t.Fatalf("second reconcilePending: %v", err)
	}
	// 3. Reset clears watermark so next reconcile runs a full scan again.
	if _, err := idx.Reset(context.Background()); err != nil {
		t.Fatalf("Reset: %v", err)
	}
	// 4. Expired full-reconcile timestamp (> 1h) triggers full scan again.
	idx.lastFullReconcileAt = time.Now().Add(-2 * time.Hour)
	if _, err := idx.reconcilePending(context.Background()); err != nil {
		t.Fatalf("expired reconcilePending: %v", err)
	}

	var selectQueries []string
	for _, c := range getCalls() {
		if strings.Contains(c.Query, "FROM messages AS m") {
			selectQueries = append(selectQueries, c.Query)
		}
	}
	if len(selectQueries) != 4 {
		t.Fatalf("expected 4 reconcile queries, got %d: %#v", len(selectQueries), selectQueries)
	}
	if strings.Contains(selectQueries[0], "m.updated_at >=") {
		t.Fatalf("first reconcile must be full scan, got: %s", selectQueries[0])
	}
	if !strings.Contains(selectQueries[1], "m.updated_at >=") {
		t.Fatalf("second reconcile must use watermark filter, got: %s", selectQueries[1])
	}
	if strings.Contains(selectQueries[2], "m.updated_at >=") {
		t.Fatalf("post-Reset reconcile must be full scan, got: %s", selectQueries[2])
	}
	if strings.Contains(selectQueries[3], "m.updated_at >=") {
		t.Fatalf("expired-window reconcile must be full scan, got: %s", selectQueries[3])
	}
}
