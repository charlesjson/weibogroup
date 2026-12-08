package viewer

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync/atomic"
	"testing"

	"weibogroup/internal/models"
)

func TestParseDMContactsAndUpstreamMessages(t *testing.T) {
	contactsPayload := map[string]any{
		"contacts": []any{
			map[string]any{
				"user": map[string]any{
					"idstr": "4761715839862414",
					"type":  float64(2),
					"name":  "测试群聊",
				},
			},
			map[string]any{
				"is_folder": true,
				"user": map[string]any{
					"idstr": "1001",
					"type":  float64(3),
					"name":  "未关注人消息",
				},
			},
			map[string]any{
				"unread_count": float64(3),
				"user": map[string]any{
					"idstr":       "80002",
					"type":        float64(1),
					"screen_name": "李四",
					"avatar_hd":   "https://tvax2.sinaimg.cn/b.jpg",
					"verified":    true,
				},
				"direct_message": map[string]any{
					"idstr":      "5000000000000020",
					"text":       "最新私信内容",
					"created_at": "Sun Dec 06 10:00:00 +0800 2026",
				},
			},
		},
	}

	threads := parseDMContactThreads("acc-1", contactsPayload)
	if len(threads) != 1 {
		t.Fatalf("expected 1 DM thread after filtering, got %d", len(threads))
	}
	th := threads[0]
	if th.PeerUID != "80002" || th.UnreadCount != 3 || th.PeerVerified != 1 || th.PeerAvatarURL != "https://tvax2.sinaimg.cn/b.jpg" {
		t.Fatalf("unexpected parsed DM thread: %+v", th)
	}
	if th.LastMessageTime <= 0 || th.LastMessageID == nil || *th.LastMessageID != "5000000000000020" {
		t.Fatalf("unexpected thread timestamp/lastMID: %+v", th)
	}

	chatPayload := map[string]any{
		"direct_messages": []any{
			map[string]any{
				"idstr":              "5000000000000020",
				"sender_id":          "999001",
				"sender_screen_name": "我自己",
				"recipient_id":       "80002",
				"text":               "分享图片",
				"time":               float64(1796540020),
				"media_type":         float64(1),
				"att_ids":            []any{"fid-123"},
			},
			map[string]any{
				"idstr":              "5000000000000010",
				"sender_id":          "80002",
				"sender_screen_name": "李四",
				"recipient_id":       "999001",
				"text":               "在吗",
				"time":               float64(1796540010),
			},
		},
	}

	msgs := parseDMUpstreamMessages("acc-1", "80002", chatPayload, "")
	if len(msgs) != 2 {
		t.Fatalf("expected 2 parsed DM messages, got %d", len(msgs))
	}
	if msgs[0].MessageID != "5000000000000010" || msgs[1].MessageID != "5000000000000020" {
		t.Fatalf("expected ascending chronological sort, got %s -> %s", msgs[0].MessageID, msgs[1].MessageID)
	}
	formatted := formatDMMessageRow(msgs[1])
	assets, _ := formatted["assets"].([]any)
	if len(assets) != 1 {
		t.Fatalf("expected 1 formatted fid asset, got %+v", formatted["assets"])
	}
}

func TestDMMessageOrderSQLUsesValidColumnAndDesc(t *testing.T) {
	order := models.MessageIDOrderFor("message_id") + " DESC"
	if !strings.Contains(order, "message_id") || strings.Contains(order, "WHEN <>''") {
		t.Fatalf("invalid DM order SQL expression: %q", order)
	}
}

func TestParseUnfollowedDMContactThreadsAndFormatting(t *testing.T) {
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

	threads := parseUnfollowedDMContactThreads("acc-1", payload)
	if len(threads) != 1 {
		t.Fatalf("expected 1 unfollowed thread, got %d", len(threads))
	}
	th := threads[0]
	if th.PeerUID != "1642585887" || th.PeerScreenName != "新浪证券" || th.IsUnfollowed != 1 || th.LastMessageText != "投资福利速领" {
		t.Fatalf("unexpected unfollowed thread: %+v", th)
	}
	row := formatDMContactRow(th)
	if row["isUnfollowed"] != true || row["lastMessage"] != "投资福利速领" {
		t.Fatalf("unexpected formatted row: %+v", row)
	}
}

func TestFetchDMUpstreamJSONAuthAndErrorMapping(t *testing.T) {
	var mode atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode.Load() {
		case 0:
			w.WriteHeader(401)
			w.Write([]byte("unauthorized"))
		case 1:
			w.WriteHeader(400)
			w.Write(jsonBytes(object{"error": "Expired token", "error_code": 21327}))
		case 2:
			w.WriteHeader(400)
			w.Write(jsonBytes(object{"error": "bad param", "error_code": 10016}))
		}
	}))
	defer srv.Close()

	origClient := dmHTTPClient
	dmHTTPClient = srv.Client()
	defer func() { dmHTTPClient = origClient }()

	cookies := testCookiesForHost("127.0.0.1")
	check := func(m int32, wantStatus int, wantCode string) {
		t.Helper()
		mode.Store(m)
		_, err := fetchDMUpstreamJSON(context.Background(), srv.URL+"/webim/2/direct_messages/contacts.json", cookies)
		var ae apiError
		if !errors.As(err, &ae) || ae.status != wantStatus || ae.code != wantCode {
			t.Fatalf("mode %d: got %#v (err=%v), want status=%d code=%s", m, ae, err, wantStatus, wantCode)
		}
	}
	check(0, 400, "WEIBO_SESSION_EXPIRED")
	check(1, 400, "WEIBO_SESSION_EXPIRED")
	check(2, 502, "DM_UPSTREAM_REJECTED")
}
