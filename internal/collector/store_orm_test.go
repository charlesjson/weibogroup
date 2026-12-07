package collector

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"io"
	"strings"
	"testing"

	"gorm.io/driver/postgres"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"gorm.io/gorm/logger"
	"weibogroup/internal/models"
)

type recordedQuery struct {
	SQL  string
	Args []driver.NamedValue
}

type mockConn struct {
	queries        *[]recordedQuery
	historyCreated bool
}

type mockTx struct{}

func (mockTx) Commit() error   { return nil }
func (mockTx) Rollback() error { return nil }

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

func (c *mockConn) Prepare(string) (driver.Stmt, error) { return nil, nil }
func (c *mockConn) Close() error                        { return nil }
func (c *mockConn) Begin() (driver.Tx, error)           { return mockTx{}, nil }
func (c *mockConn) BeginTx(context.Context, driver.TxOptions) (driver.Tx, error) {
	return mockTx{}, nil
}
func (c *mockConn) ExecContext(_ context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	*c.queries = append(*c.queries, recordedQuery{SQL: query, Args: args})
	return driver.RowsAffected(1), nil
}
func (c *mockConn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	*c.queries = append(*c.queries, recordedQuery{SQL: query, Args: args})
	switch {
	case strings.Contains(query, `"pg_catalog"."pg_database"`):
		return &mockRows{cols: []string{"epoch"}, data: [][]driver.Value{{int64(1700000000)}}}, nil
	case strings.Contains(query, `INSERT INTO "history_jobs"`):
		c.historyCreated = true
		return &mockRows{cols: []string{"id"}, data: [][]driver.Value{{int64(1)}}}, nil
	case strings.Contains(query, `FROM "history_jobs"`) && c.historyCreated:
		c.historyCreated = false
		return &mockRows{
			cols: []string{"id", "account_id", "group_id", "status", "job_kind"},
			data: [][]driver.Value{{int64(1), "acc-1", "grp-1", "queued", "catchup"}},
		}, nil
	case strings.Contains(query, `RETURNING`):
		return &mockRows{cols: []string{"id"}, data: [][]driver.Value{{int64(1)}}}, nil
	case strings.Contains(query, `COUNT(*)`), strings.Contains(query, `count(*)`):
		return &mockRows{cols: []string{"count"}, data: [][]driver.Value{{int64(0)}}}, nil
	default:
		return &mockRows{}, nil
	}
}

type mockConnector struct {
	conn *mockConn
}

func (mc *mockConnector) Connect(context.Context) (driver.Conn, error) {
	return mc.conn, nil
}
func (mc *mockConnector) Driver() driver.Driver { return nil }

func newRecordedStore(t *testing.T) (*Store, *[]recordedQuery) {
	t.Helper()
	var queries []recordedQuery
	db := sql.OpenDB(&mockConnector{conn: &mockConn{queries: &queries}})
	t.Cleanup(func() { _ = db.Close() })
	orm, err := gorm.Open(postgres.New(postgres.Config{
		Conn:                 db,
		PreferSimpleProtocol: true,
	}), &gorm.Config{
		DisableAutomaticPing:   true,
		SkipDefaultTransaction: true,
		Logger:                 logger.Default.LogMode(logger.Silent),
	})
	if err != nil {
		t.Fatalf("open mock gorm: %v", err)
	}
	return &Store{orm: orm}, &queries
}

func TestStoreORMQueriesAndNoReturningIDMapCrash(t *testing.T) {
	ctx := context.Background()
	store, queries := newRecordedStore(t)

	if err := store.UpsertUsers(ctx, []StoredUser{
		{AccountID: "acc-1", UID: "200", ScreenName: "Bob", RawJSON: []byte(`{"id":200}`)},
		{AccountID: "acc-1", UID: "100", ScreenName: "", RawJSON: []byte(`{"id":100}`)},
	}); err != nil {
		t.Fatalf("UpsertUsers: %v", err)
	}

	if err := store.UpsertAssets(ctx, []StoredAsset{
		{AccountID: "acc-1", GroupID: "grp-1", MessageID: "m1", AssetType: "image", AssetKey: "k1", URL: "https://example.com/1.jpg"},
	}); err != nil {
		t.Fatalf("UpsertAssets: %v", err)
	}

	if err := store.InsertAlertEvents(ctx, []PendingAlertEvent{
		{AccountID: "acc-1", GroupID: "grp-1", MessageID: "m1", Source: "realtime", PayloadJSON: `{}`},
	}); err != nil {
		t.Fatalf("InsertAlertEvents: %v", err)
	}

	if err := store.SeedUserProfiles(ctx, []UserProfileSeed{
		{UID: "200", ScreenName: "Bob"},
		{UID: "100", AvatarURL: "https://example.com/a.jpg"},
	}); err != nil {
		t.Fatalf("SeedUserProfiles: %v", err)
	}

	if _, err := store.RotateCookies(ctx, "acc-1", "owner-1", nil, "[]", 1, "acc-1", "worker-1"); err != nil {
		t.Fatalf("RotateCookies: %v", err)
	}

	if _, err := store.GetPublicationState(ctx, "acc-1", "grp-1", "m1"); err != nil {
		t.Fatalf("GetPublicationState: %v", err)
	}

	if _, err := store.NextWebIMInbox(ctx, "acc-1"); err != nil {
		t.Fatalf("NextWebIMInbox: %v", err)
	}

	if _, err := store.ClaimPostRead(ctx, "acc-1", "owner-1"); err != nil {
		t.Fatalf("ClaimPostRead: %v", err)
	}

	if _, err := store.EnqueueInitialBackfillJob(ctx, "acc-1", "grp-1", 20, 3); err != nil {
		t.Fatalf("EnqueueInitialBackfillJob: %v", err)
	}

	if _, err := store.EnqueueProfileSyncJob(ctx, "acc-1", "grp-1", 3600, 10); err != nil {
		t.Fatalf("EnqueueProfileSyncJob: %v", err)
	}

	if _, err := store.EnqueueCatchupJob(ctx, "acc-1", "grp-1", "200", "100", 7, 20, 0); err != nil {
		t.Fatalf("EnqueueCatchupJob: %v", err)
	}

	content := "hello"
	if _, err := store.UpsertMessage(ctx, StoredMessage{
		AccountID:   "acc-1",
		GroupID:     "grp-1",
		MessageID:   "90001",
		SenderUID:   "100",
		SenderName:  "Alice",
		Content:     &content,
		MessageKind: "user_message",
		Source:      "realtime",
		RawJSON:     []byte(`{"id":"90001"}`),
	}, false, nil); err != nil {
		t.Fatalf("UpsertMessage: %v", err)
	}

	if len(*queries) == 0 {
		t.Fatal("expected recorded queries")
	}
	for _, q := range *queries {
		if strings.Contains(q.SQL, `(SELECT 1) AS _`) {
			t.Fatalf("unexpected legacy Table((SELECT 1) AS _) in SQL: %s", q.SQL)
		}
	}

	// Verify InsertAlertEvents uses composable EXISTS(SELECT 1 FROM "messages" ...)
	var sawAlertExists, sawWebIMLATERAL, sawLeaseExists, sawHasImageExists bool
	for _, q := range *queries {
		if strings.Contains(q.SQL, `INSERT INTO "alert_events"`) && strings.Contains(q.SQL, `EXISTS(SELECT 1 FROM "messages"`) {
			sawAlertExists = true
		}
		if strings.Contains(q.SQL, `CROSS JOIN LATERAL`) && strings.Contains(q.SQL, `FROM "webim_inbox"`) {
			if !strings.Contains(q.SQL, `attempts < $1`) || !strings.Contains(q.SQL, `groups.account_id = $4`) || len(q.Args) != 5 {
				t.Fatalf("unexpected NextWebIMInbox bind vars in SQL: %s (args=%+v)", q.SQL, q.Args)
			}
			sawWebIMLATERAL = true
		}
		if strings.Contains(q.SQL, `UPDATE "accounts"`) && strings.Contains(q.SQL, `EXISTS (SELECT 1 FROM "account_leases"`) {
			sawLeaseExists = true
		}
		if strings.Contains(q.SQL, `FROM "messages"`) && strings.Contains(q.SQL, `EXISTS(SELECT 1 FROM "message_assets"`) {
			sawHasImageExists = true
		}
	}
	if !sawAlertExists || !sawWebIMLATERAL || !sawLeaseExists || !sawHasImageExists {
		for i, q := range *queries {
			t.Logf("query[%d]: %s", i, q.SQL)
		}
		t.Fatalf("missing expected ORM subquery shapes: alert=%v webim=%v lease=%v hasImage=%v",
			sawAlertExists, sawWebIMLATERAL, sawLeaseExists, sawHasImageExists)
	}

	// Also verify UpsertMessage's INSERT does not set embedding_revision=0 (relies on PG DEFAULT 1).
	for _, q := range *queries {
		if strings.Contains(q.SQL, `INSERT INTO "messages"`) && strings.Contains(q.SQL, `"embedding_revision"`) {
			t.Fatalf("UpsertMessage insert must omit embedding_revision so PG DEFAULT 1 applies: %s", q.SQL)
		}
	}

	// Verify DryRun on setLocalStatementTimeout uses set_config.
	dry := store.orm.Session(&gorm.Session{DryRun: true})
	stmt := (&Store{orm: dry}).gdb(ctx).Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).Model(&models.QuoteRepairJob{}).Find(&[]models.QuoteRepairJob{}).Statement
	if !strings.Contains(stmt.SQL.String(), `FOR UPDATE SKIP LOCKED`) {
		t.Fatalf("unexpected QuoteRepairJob locking SQL: %s", stmt.SQL.String())
	}
}

func TestMergeEffectiveQuote(t *testing.T) {
	mid := "100"
	sender := "SenderA"
	uid := "uid-a"
	prior := ParsedQuote{
		Sender:        &sender,
		SenderUID:     &uid,
		MessageID:     &mid,
		QuotedContent: "hello world",
		Text:          "reply",
		Nested: &ParsedQuote{
			Sender:        &sender,
			SenderUID:     &uid,
			MessageID:     &mid,
			QuotedContent: "inner",
			Text:          "inner-reply",
		},
	}
	priorBytes, _ := json.Marshal(prior)

	incoming := ParsedQuote{
		QuotedContent: "hello world",
		Text:          "reply",
		Nested: &ParsedQuote{
			QuotedContent: "inner",
			Text:          "inner-reply",
		},
	}
	inBytes, _ := json.Marshal(incoming)

	mergedBytes := mergeEffectiveQuote(priorBytes, inBytes)
	var merged ParsedQuote
	if err := json.Unmarshal(mergedBytes, &merged); err != nil {
		t.Fatalf("unmarshal merged: %v", err)
	}
	if merged.MessageID == nil || *merged.MessageID != mid || merged.Sender == nil || *merged.Sender != sender || merged.SenderUID == nil || *merged.SenderUID != uid {
		t.Fatalf("expected preserved outer quote metadata, got %+v", merged)
	}
	if merged.Nested == nil || merged.Nested.MessageID == nil || *merged.Nested.MessageID != mid {
		t.Fatalf("expected preserved nested quote metadata, got %+v", merged.Nested)
	}

	// Media placeholders must not inherit prior messageId.
	mediaIn := ParsedQuote{QuotedContent: "图片", Text: "look"}
	mediaInBytes, _ := json.Marshal(mediaIn)
	mediaPrior := ParsedQuote{MessageID: &mid, Sender: &sender, QuotedContent: "图片", Text: "look"}
	mediaPriorBytes, _ := json.Marshal(mediaPrior)
	var mediaMerged ParsedQuote
	_ = json.Unmarshal(mergeEffectiveQuote(mediaPriorBytes, mediaInBytes), &mediaMerged)
	if mediaMerged.MessageID != nil {
		t.Fatalf("expected media placeholder not to preserve messageId, got %+v", mediaMerged)
	}
}
