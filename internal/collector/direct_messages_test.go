package collector

import (
	"net/url"
	"strings"
	"testing"
)

func TestQueryDirectMessagesURL(t *testing.T) {
	uStr := QueryDirectMessagesURL("80001", "50001", 200)
	u, err := url.Parse(uStr)
	if err != nil {
		t.Fatal(err)
	}
	if u.Host != "api.weibo.com" || u.Path != "/webim/2/direct_messages/conversation.json" {
		t.Fatalf("unexpected url: %s", uStr)
	}
	q := u.Query()
	if q.Get("uid") != "80001" || q.Get("max_id") != "50001" || q.Get("count") != "100" || q.Get("convert_emoji") != "1" {
		t.Fatalf("unexpected query params: %v", q)
	}
}

func TestParseDirectMessageContactsAndMessages(t *testing.T) {
	contactsPayload := map[string]any{
		"contacts": []any{
			map[string]any{
				"user": map[string]any{"idstr": "4761715839862414", "type": float64(2), "name": "GroupChat"},
			},
			map[string]any{
				"is_folder": true,
				"user":      map[string]any{"idstr": "1001", "type": float64(3), "name": "Unfollowed"},
			},
			map[string]any{
				"unread_count": float64(2),
				"user": map[string]any{
					"idstr":        "80001",
					"type":         float64(1),
					"screen_name":  "张三",
					"avatar_large": "https://tvax1.sinaimg.cn/a.jpg",
					"verified":     true,
				},
				"direct_message": map[string]any{
					"idstr":      "5000999",
					"text":       "最近怎么样",
					"created_at": "Sun Dec 06 10:00:00 +0800 2026",
				},
			},
		},
	}

	threads := ParseDirectMessageContacts("acc-1", contactsPayload)
	if len(threads) != 1 {
		t.Fatalf("expected 1 filtered DM thread, got %d (%+v)", len(threads), threads)
	}
	th := threads[0]
	if th.PeerUID != "80001" || th.PeerScreenName != "张三" || th.UnreadCount != 2 || th.LastMessageTime <= 0 {
		t.Fatalf("unexpected parsed DM thread: %+v", th)
	}
	if th.LastMessageID == nil || *th.LastMessageID != "5000999" {
		t.Fatalf("expected LastMessageID=5000999, got %v", th.LastMessageID)
	}

	chatPayload := map[string]any{
		"direct_messages": []any{
			map[string]any{
				"idstr":        "5000000000000020",
				"sender_id":    "999001",
				"recipient_id": "80001",
				"text":         "分享图片",
				"time":         float64(1796540020),
				"media_type":   float64(1),
				"att_ids":      []any{"fid-abc"},
			},
			map[string]any{
				"idstr":        "5000000000000010",
				"sender_id":    "80001",
				"recipient_id": "999001",
				"text":         "hello",
				"time":         float64(1796540010),
			},
		},
	}

	msgs := ParseDirectMessages("acc-1", "80001", chatPayload)
	if len(msgs) != 2 {
		t.Fatalf("expected 2 DM messages, got %d", len(msgs))
	}
	if msgs[0].MessageID != "5000000000000010" || msgs[1].MessageID != "5000000000000020" {
		t.Fatalf("expected chronological sort, got %s then %s", msgs[0].MessageID, msgs[1].MessageID)
	}
	if !strings.Contains(string(msgs[1].AssetsJSON), "fid-abc") {
		t.Fatalf("expected fid asset in AssetsJSON, got %s", string(msgs[1].AssetsJSON))
	}
}

func TestParseUnfollowedDirectMessageContactsAndMessageKey(t *testing.T) {
	uStr := QueryUnfollowedContactsURL(150)
	u, err := url.Parse(uStr)
	if err != nil {
		t.Fatal(err)
	}
	if u.Host != "api.weibo.com" || u.Path != "/webim/2/direct_messages/public/contacts.json" {
		t.Fatalf("unexpected unfollowed contacts url: %s", uStr)
	}

	uConvStr := QueryUnfollowedDirectMessagesURL("1642585887", "", 20)
	uConv, err := url.Parse(uConvStr)
	if err != nil {
		t.Fatal(err)
	}
	if uConv.Path != "/webim/2/direct_messages/public/conversation.json" || uConv.Query().Get("is_encoded") != "0" {
		t.Fatalf("unexpected unfollowed conv url: %s", uConvStr)
	}

	payload := map[string]any{
		"contacts": []any{
			map[string]any{
				"unread_count": float64(1),
				"user": map[string]any{
					"idStr":             "1642585887",
					"type":              float64(1),
					"name":              "新浪证券",
					"profile_image_url": "https://tvax2.sinaimg.cn/s.jpg",
					"verified":          true,
				},
				"message": map[string]any{
					"idstr":      "5335384591436050",
					"text":       "投资福利速领",
					"created_at": "Mon Aug 24 10:24:36 +0800 2026",
				},
			},
		},
	}

	threads := ParseUnfollowedDirectMessageContacts("acc-1", payload)
	if len(threads) != 1 {
		t.Fatalf("expected 1 unfollowed thread, got %d", len(threads))
	}
	th := threads[0]
	if th.PeerUID != "1642585887" || th.PeerScreenName != "新浪证券" || th.IsUnfollowed != 1 || th.LastMessageText != "投资福利速领" || th.LastMessageTime <= 0 {
		t.Fatalf("unexpected unfollowed thread: %+v", th)
	}
	if th.LastMessageID == nil || *th.LastMessageID != "5335384591436050" {
		t.Fatalf("expected LastMessageID=5335384591436050, got %v", th.LastMessageID)
	}
}
