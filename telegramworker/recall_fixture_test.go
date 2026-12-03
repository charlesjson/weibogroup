package main

import (
	"context"
	"encoding/json"
	"errors"
	"os"
	"testing"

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
