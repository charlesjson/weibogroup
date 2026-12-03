package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/google/uuid"
	"weibogroup/internal/workerconfig"
)

// The TS upgrade fixture uses real delivery result transitions and their audit
// records. Only the provider result after the delivery fence is simulated.
func TestRecallRepairDeliveryResults(t *testing.T) {
	dsn := os.Getenv("COLLECTOR_FIXTURE_SCHEMA_URL")
	if dsn == "" {
		t.Skip("isolated upgrade fixture")
	}
	var results map[int64][]string
	if err := json.Unmarshal([]byte(os.Getenv("RECALL_FIXTURE_RESULTS")), &results); err != nil {
		t.Fatal(err)
	}
	db, err := workerconfig.OpenDB(dsn, "recall-result-fixture")
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	gdb, err := workerconfig.OpenGorm(db)
	if err != nil {
		t.Fatal(err)
	}
	w := worker{db: gdb}
	for id, outcomes := range results {
		for _, outcome := range outcomes {
			var row struct {
				Owner    string
				Channel  int
				Chat     string
				Attempts int
			}
			if err = gdb.Table("push_jobs").Select("owner_user_id AS owner,channel_config_id AS channel,target_chat AS chat,attempts").Where("id=?", id).Take(&row).Error; err != nil {
				t.Fatal(err)
			}
			token := uuid.NewString()
			if err = gdb.Table("push_jobs").Where("id=?", id).Updates(map[string]any{"status": "delivering", "claim_token": token, "claimed_at": 1}).Error; err != nil {
				t.Fatal(err)
			}
			var result error
			switch outcome {
			case "in-flight":
				continue
			case "sent":
			case "dead":
				result = &apiError{403, "provider refused fixture", 0}
			case "limited":
				result = &apiError{429, "rate limited fixture", 60}
			case "timeout":
				result = errors.New("Telegram request failed or timed out")
			default:
				t.Fatal("unknown fixture result")
			}
			ok, err := w.finish(context.Background(), queue{table: "push_jobs", platform: "telegram"}, job{id: id, owner: row.Owner, channel: row.Channel, chat: row.Chat, token: token, attempts: row.Attempts}, result)
			if err != nil || !ok {
				t.Fatalf("delivery result not committed: %v", err)
			}
		}
	}
}

// Exercise the pre-upgrade claim -> send -> lost writeback -> lease reclaim
// path end to end. The only provider is a private httptest loopback endpoint.
func TestRecallRepairLostAcknowledgement(t *testing.T) {
	dsn := os.Getenv("COLLECTOR_FIXTURE_SCHEMA_URL")
	if dsn == "" {
		t.Skip("isolated upgrade fixture")
	}
	expected, err := strconv.ParseInt(os.Getenv("RECALL_FIXTURE_JOB_ID"), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	code, err := strconv.Atoi(os.Getenv("RECALL_FIXTURE_SECOND_STATUS"))
	if err != nil || (code != 200 && code != 403 && code != 429) {
		t.Fatal("invalid response code")
	}
	sqlDB, err := workerconfig.OpenDB(dsn, "recall-writeback-fixture")
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()
	db, err := workerconfig.OpenGorm(sqlDB)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	drainFinal := os.Getenv("RECALL_FIXTURE_FINAL_DRAIN") == "1"
	var calls, accepted atomic.Int32
	provider := httptest.NewServer(http.HandlerFunc(func(rw http.ResponseWriter, r *http.Request) {
		if !strings.HasSuffix(r.URL.Path, "/sendMessage") {
			http.NotFound(rw, r)
			return
		}
		if drainFinal {
			var sent struct {
				Text string `json:"text"`
			}
			if err := json.NewDecoder(r.Body).Decode(&sent); err != nil || !strings.Contains(sent.Text, "origin_keyword") || strings.Contains(sent.Text, "撤回了一条消息") {
				t.Error("unexpected content during final drain")
			}
		}
		if calls.Add(1) == 1 {
			accepted.Add(1)
			fmt.Fprint(rw, `{"ok":true,"result":{"message_id":999}}`)
			return
		}
		rw.WriteHeader(code)
		fmt.Fprintf(rw, `{"ok":false,"error_code":%d,"description":"rejected"}`, code)
	}))
	defer provider.Close()
	if err = db.Exec("UPDATE telegram_bots SET api_root=?,proxy_type='none'", provider.URL).Error; err != nil {
		t.Fatal(err)
	}
	w := worker{db: db, zone: time.UTC}
	q := queue{platform: "telegram", table: "push_jobs", limit: 16}
	if drainFinal {
		if err = w.drain(ctx, q); err != nil {
			t.Fatal(err)
		}
		if err = w.drain(ctx, q); err != nil {
			t.Fatal(err)
		}
		if calls.Load() != 1 || accepted.Load() != 1 {
			t.Fatalf("expected one proven-undelivered correction, saw %d", calls.Load())
		}
		var n int64
		if err = db.Table("push_jobs").Where("id=? AND status='sent' AND sent_at IS NOT NULL", expected).Count(&n).Error; err != nil || n != 1 {
			t.Fatal("wrong correction acknowledged")
		}
		return
	}
	// Claim this job through the real queue without delaying any other job.
	var created int64
	if err = db.Table("push_jobs").Select("created_at").Where("id=?", expected).Scan(&created).Error; err != nil {
		t.Fatal(err)
	}
	if err = db.Exec("UPDATE push_jobs SET created_at=(SELECT min(created_at)-1 FROM push_jobs) WHERE id=?", expected).Error; err != nil {
		t.Fatal(err)
	}
	defer func() {
		if e := db.Exec("UPDATE push_jobs SET created_at=? WHERE id=?", created, expected).Error; e != nil {
			t.Error(e)
		}
	}()
	first, ok, err := w.claimOne(ctx, q, "telegram")
	if err != nil || !ok || first.id != expected {
		t.Fatalf("first claim: %v", err)
	}
	if code == 200 {
		if err = w.deliver(ctx, q, first); err != nil || calls.Load() != 1 || accepted.Load() != 1 {
			t.Fatalf("confirmed delivery: %v", err)
		}
		var n int64
		err = db.Table("push_jobs").Where("id=? AND status='sent' AND sent_at IS NOT NULL", expected).Count(&n).Error
		if err != nil || n != 1 {
			t.Fatalf("acknowledgement not committed: %v", err)
		}
		return
	}
	if err = db.Exec(`CREATE FUNCTION fixture_reject_writeback() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.status='sent' THEN RAISE EXCEPTION 'fixture failed commit'; END IF; RETURN NEW; END $$`).Error; err != nil {
		t.Fatal(err)
	}
	if err = db.Exec("CREATE TRIGGER fixture_writeback BEFORE UPDATE ON push_jobs FOR EACH ROW EXECUTE FUNCTION fixture_reject_writeback()").Error; err != nil {
		t.Fatal(err)
	}
	if err = w.deliver(ctx, q, first); err == nil || accepted.Load() != 1 {
		t.Fatalf("first send was not acknowledged with lost commit: %v", err)
	}
	if err = db.Exec("DROP TRIGGER fixture_writeback ON push_jobs; DROP FUNCTION fixture_reject_writeback()").Error; err != nil {
		t.Fatal(err)
	}
	res := db.Exec("UPDATE push_jobs SET claimed_at=extract(epoch from now())::int-901 WHERE id=? AND status='delivering' AND sent_at IS NULL", expected)
	if res.Error != nil || res.RowsAffected != 1 {
		t.Fatal("no stale delivering lease")
	}
	second, ok, err := w.claimOne(ctx, q, "telegram")
	if err != nil || !ok || second.id != first.id || second.token == first.token {
		t.Fatalf("lease was not reclaimed: %v", err)
	}
	if os.Getenv("RECALL_FIXTURE_PAUSE_RECLAIM") == "1" {
		if calls.Load() != 1 || accepted.Load() != 1 {
			t.Fatal("missing successful send before reclaim")
		}
		return // TS now disables the channel while the reclaimed lease is sending.
	}
	if err = w.deliver(ctx, q, second); err != nil {
		t.Fatal(err)
	}
	if calls.Load() != 2 || accepted.Load() != 1 {
		t.Fatal("incorrect external side effects")
	}
}

// The caller runs one loopback provider for the whole upgrade and deliberately
// aborts the success writeback with a database trigger before expiring the lease.
func TestRecallUpgradeQueue(t *testing.T) {
	dsn := os.Getenv("COLLECTOR_FIXTURE_SCHEMA_URL")
	if dsn == "" {
		t.Skip("isolated upgrade fixture")
	}
	sqlDB, err := workerconfig.OpenDB(dsn, "recall-upgrade-queue")
	if err != nil {
		t.Fatal(err)
	}
	defer sqlDB.Close()
	db, err := workerconfig.OpenGorm(sqlDB)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	w := worker{db: db, zone: time.UTC}
	q := queue{platform: "telegram", table: "push_jobs", limit: 16}
	if os.Getenv("RECALL_FIXTURE_OPERATION") == "drain" {
		if err = w.drain(ctx, q); err != nil {
			t.Fatal(err)
		}
		return
	}
	id, err := strconv.ParseInt(os.Getenv("RECALL_FIXTURE_JOB_ID"), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	first, ok, err := w.claimOne(ctx, q, "telegram")
	if err != nil || !ok || first.id != id {
		t.Fatalf("initial claim: %v", err)
	}
	if err = w.deliver(ctx, q, first); err == nil || !strings.Contains(err.Error(), "fixture lost writeback") {
		t.Fatalf("expected failed success writeback, got %v", err)
	}
	res := db.Exec("UPDATE push_jobs SET claimed_at=extract(epoch from now())::int-901 WHERE id=? AND status='delivering'", id)
	if res.Error != nil || res.RowsAffected != 1 {
		t.Fatal("expected stale delivery")
	}
	next, ok, err := w.claimOne(ctx, q, "telegram")
	if err != nil || !ok || next.id != id || next.token == first.token {
		t.Fatalf("reclaim: %v", err)
	}
}
