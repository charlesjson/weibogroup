package migrations

import (
	"database/sql"
	"os"
	"slices"
	"testing"

	"github.com/lib/pq"

	"weibogroup/internal/msgtype"
)

func TestRepairMessageCardTypes(t *testing.T) {
	dsn := os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL")
	if dsn == "" {
		t.Skip("requires test PostgreSQL")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	tx, err := db.Begin()
	if err != nil {
		t.Fatal(err)
	}
	defer tx.Rollback()
	_, err = tx.Exec(`
		CREATE TEMP TABLE messages (
			account_id text DEFAULT 'a', group_id text DEFAULT 'g', message_id text PRIMARY KEY,
			media_type int, message_type int, raw_json jsonb, content text, is_system int DEFAULT 0,
			is_recalled int, message_kind text DEFAULT 'user_message', is_deleted int DEFAULT 0
		);
		CREATE TEMP TABLE message_assets (
			account_id text, group_id text, message_id text, asset_type text, title text
		);`)
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		id       string
		media    int
		recalled int
		raw      string
	}{
		{"share", 13, 0, `{"url_objects":[{"title":"share"}]}`},
		{"recalled-share", 13, 1, `{"url_objects":[{"title":"share"}]}`},
		{"nested", 0, 0, `{"url_objects":[{"object":{"object":{"object":{"object_type":"redpacket"}}}}]}`},
		{"hint", 0, 0, `{"url_objects":[{"scheme":"ordinary","info":{"url_long":"sinaweibo://redpacket/1"}}]}`},
		{"placeholder", 13, 0, `{"text":"[红包]","url_objects":[{"title":"card"}]}`},
		{"mixed", 13, 0, `{"audio_url":"voice","url_objects":[{"title":"card"}]}`},
		{"status", 13, 0, `{"url_objects":[{"status":{"object_type":"redpacket"}}]}`},
		{"too-deep", 0, 0, `{"url_objects":[{"object":{"object":{"object":{"object":{"object_type":"redpacket"}}}}}]}`},
		{"empty", 13, 0, `{"url_objects":[{},null]}`},
		{"plain", 0, 0, `{}`},
	}
	for _, tc := range cases {
		_, err := tx.Exec("INSERT INTO messages(message_id,media_type,is_recalled,raw_json) VALUES ($1,$2,$3,$4)", tc.id, tc.media, tc.recalled, tc.raw)
		if err != nil {
			t.Fatal(err)
		}
	}
	apply := func(name string) int64 {
		t.Helper()
		body, err := files.ReadFile(name)
		if err != nil {
			t.Fatal(err)
		}
		result, err := tx.Exec(string(body))
		if err != nil {
			t.Fatal(err)
		}
		n, err := result.RowsAffected()
		if err != nil {
			t.Fatal(err)
		}
		return n
	}
	apply("0099_message_types_column.sql")
	const repair = "0101_repair_message_card_types.sql"
	apply(repair)
	for _, tc := range cases {
		var got pq.StringArray
		if err := tx.QueryRow("SELECT message_types FROM messages WHERE message_id=$1", tc.id).Scan(&got); err != nil {
			t.Fatal(err)
		}
		want := msgtype.ClassifyFromRawBytes(&tc.media, nil, nil, 0, tc.recalled, "user_message", "", []byte(tc.raw), false)
		slices.Sort(got)
		slices.Sort(want)
		if !slices.Equal([]string(got), want) {
			t.Errorf("%s: got %v, want %v", tc.id, got, want)
		}
	}
	if n := apply(repair); n != 0 {
		t.Errorf("repeat repair updated %d rows", n)
	}
}
