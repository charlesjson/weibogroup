package viewer

import (
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"weibogroup/internal/workerconfig"
)

func setupWebIMTestEnv(t *testing.T, handler http.HandlerFunc) (*Server, func()) {
	t.Helper()
	srv := httptest.NewServer(handler)
	origBase := dmAPIBase
	origClient := dmHTTPClient
	dmAPIBase = srv.URL
	dmHTTPClient = srv.Client()

	s := &Server{
		emojiManifestPath: filepath.Join(t.TempDir(), "weibo-emotions-manifest.json"),
		webIMSessionOverride: func(_ context.Context, _ string, accountID string) (dmSessionRow, error) {
			switch accountID {
			case "archived-acc":
				return dmSessionRow{Cookies: testCookiesForHost("127.0.0.1"), UID: "999001", Archived: true}, nil
			case "nocookie-acc":
				return dmSessionRow{Cookies: "[]", UID: "999001", Archived: false}, nil
			case "missing-acc":
				return dmSessionRow{}, accountMissing
			default:
				return dmSessionRow{Cookies: testCookiesForHost("127.0.0.1"), UID: "999001", Archived: false}, nil
			}
		},
	}

	cleanup := func() {
		dmAPIBase = origBase
		dmHTTPClient = origClient
		srv.Close()
	}
	return s, cleanup
}

func makeWebIMRequest(method, rawURL string, pathVals map[string]string, body object) *request {
	r := httptest.NewRequest(method, rawURL, nil)
	for k, v := range pathVals {
		r.SetPathValue(k, v)
	}
	return &request{
		Request:     r,
		routeMethod: method,
		owner:       "owner-1",
		q:           viewerQuery(r.URL),
		body:        body,
		w:           httptest.NewRecorder(),
	}
}

func TestWebIMListBilateralFriendsAndLookupUser(t *testing.T) {
	var mode atomic.Int32
	var lastLookupQuery url.Values

	s, cleanup := setupWebIMTestEnv(t, func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/webim/query_bilateral_friends.json":
			if r.URL.Query().Get("source") != "209678993" {
				t.Errorf("expected source=209678993, got %q", r.URL.Query().Get("source"))
			}
			switch mode.Load() {
			case 0:
				w.Write(jsonBytes(object{
					"friends": []any{
						object{"idstr": "1001", "screen_name": "Alice", "avatar_hd": "https://tvax1.sinaimg.cn/a.jpg", "verified": true, "description": "dev"},
						object{"idstr": "1001", "screen_name": "Alice Dup"},
						object{"idstr": "bad-id", "screen_name": "Invalid"},
						object{"id": 1002, "name": "Bob", "profile_image_url": "https://tvax2.sinaimg.cn/b.jpg"},
					},
				}))
			case 1:
				// Bare array response fallback.
				w.Write(jsonBytes([]any{
					object{"uid": "2001", "screen_name": "Charlie"},
				}))
			}
		case "/webim/2/users/show.json":
			lastLookupQuery = r.URL.Query()
			switch mode.Load() {
			case 0:
				w.Write(jsonBytes(object{
					"idstr":        "30001",
					"screen_name":  "张三",
					"avatar_large": "https://tvax3.sinaimg.cn/z.jpg",
					"verified":     false,
					"description":  "hello",
				}))
			case 1:
				w.WriteHeader(400)
				w.Write(jsonBytes(object{"error": "User does not exists!", "error_code": 20003}))
			case 2:
				w.Write(jsonBytes(object{}))
			}
		default:
			http.NotFound(w, r)
		}
	})
	defer cleanup()

	// 1. Bilateral friends full list (deduped + invalid filtered).
	res, err := s.listBilateralFriends(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/friends/bilateral", map[string]string{"accountId": "acc-1"}, nil))
	if err != nil {
		t.Fatalf("listBilateralFriends failed: %v", err)
	}
	friends := res.(object)["friends"].([]object)
	if len(friends) != 2 || friends[0]["uid"] != "1001" || friends[0]["verified"] != true || friends[1]["uid"] != "1002" {
		t.Fatalf("unexpected friends list: %+v", friends)
	}

	// 2. Bilateral friends filtered by q (case-insensitive nickname and UID).
	res, err = s.listBilateralFriends(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/friends/bilateral?q=alice", map[string]string{"accountId": "acc-1"}, nil))
	if err != nil {
		t.Fatalf("filtered listBilateralFriends failed: %v", err)
	}
	friends = res.(object)["friends"].([]object)
	if len(friends) != 1 || friends[0]["uid"] != "1001" {
		t.Fatalf("expected 1 match for q=alice, got %+v", friends)
	}

	// 3. Bare array upstream response.
	mode.Store(1)
	res, err = s.listBilateralFriends(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/friends/bilateral", map[string]string{"accountId": "acc-1"}, nil))
	if err != nil {
		t.Fatalf("bare array bilateral friends failed: %v", err)
	}
	friends = res.(object)["friends"].([]object)
	if len(friends) != 1 || friends[0]["uid"] != "2001" {
		t.Fatalf("unexpected bare array friends: %+v", friends)
	}

	// 4. Lookup user by UID.
	mode.Store(0)
	res, err = s.lookupWeiboUser(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/weibo-users/lookup?uid=30001", map[string]string{"accountId": "acc-1"}, nil))
	if err != nil {
		t.Fatalf("lookupWeiboUser by uid failed: %v", err)
	}
	user := res.(object)["user"].(object)
	if user["uid"] != "30001" || user["screenName"] != "张三" || lastLookupQuery.Get("uid") != "30001" {
		t.Fatalf("unexpected lookup user: %+v query=%v", user, lastLookupQuery)
	}

	// 5. Lookup user by screenName.
	res, err = s.lookupWeiboUser(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/weibo-users/lookup?screenName=%E5%BC%A0%E4%B8%89", map[string]string{"accountId": "acc-1"}, nil))
	if err != nil {
		t.Fatalf("lookupWeiboUser by screenName failed: %v", err)
	}
	if lastLookupQuery.Get("screen_name") != "张三" {
		t.Fatalf("expected screen_name=张三, got %v", lastLookupQuery)
	}

	// 6. Lookup validation errors.
	if _, err := s.lookupWeiboUser(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/weibo-users/lookup", map[string]string{"accountId": "acc-1"}, nil)); err == nil {
		t.Fatal("expected error when neither uid nor screenName provided")
	}
	if _, err := s.lookupWeiboUser(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/weibo-users/lookup?uid=abc", map[string]string{"accountId": "acc-1"}, nil)); err == nil {
		t.Fatal("expected error for non-numeric uid")
	}

	// 7. Lookup upstream 20003 and empty payload -> 404 USER_NOT_FOUND.
	mode.Store(1)
	if _, err := s.lookupWeiboUser(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/weibo-users/lookup?uid=99999", map[string]string{"accountId": "acc-1"}, nil)); err == nil {
		t.Fatal("expected 404 for error_code 20003")
	} else {
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 404 || ae.code != "USER_NOT_FOUND" {
			t.Fatalf("expected 404 USER_NOT_FOUND, got %+v", err)
		}
	}
	mode.Store(2)
	if _, err := s.lookupWeiboUser(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/weibo-users/lookup?uid=99999", map[string]string{"accountId": "acc-1"}, nil)); err == nil {
		t.Fatal("expected 404 for empty user payload")
	} else {
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 404 || ae.code != "USER_NOT_FOUND" {
			t.Fatalf("expected 404 USER_NOT_FOUND, got %+v", err)
		}
	}
}

func TestWebIMConversationPinAndGroupMute(t *testing.T) {
	var lastPath string
	var lastForm url.Values
	var switchMode atomic.Int32
	var rejectNext atomic.Bool

	s, cleanup := setupWebIMTestEnv(t, func(w http.ResponseWriter, r *http.Request) {
		lastPath = r.URL.Path
		if r.Method == http.MethodPost {
			_ = r.ParseForm()
			lastForm = r.Form
			if rejectNext.Load() {
				w.Write(jsonBytes(object{"result": false}))
				return
			}
			w.Write(jsonBytes(object{"result": true}))
			return
		}
		if r.URL.Path == "/webim/2/notice_center/discussion_group/push_settings.json" {
			if r.URL.Query().Get("dgid") != "476171" || r.URL.Query().Get("call_from") != "mobile" {
				t.Errorf("unexpected push_settings query: %v", r.URL.Query())
			}
			switch switchMode.Load() {
			case 0:
				w.Write(jsonBytes(object{"switch": 1}))
			case 1:
				w.Write(jsonBytes(object{"switch": 0}))
			case 2:
				w.Write(jsonBytes(object{"data": object{"switch": true}}))
			}
			return
		}
		http.NotFound(w, r)
	})
	defer cleanup()

	// 1. Pin DM.
	res, err := s.setConversationPin(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/conversations/pin", map[string]string{"accountId": "acc-1"}, object{
		"targetType": "dm", "targetId": "123456", "pinned": true,
	}))
	if err != nil {
		t.Fatalf("pin DM failed: %v", err)
	}
	if lastPath != "/webim/2/direct_messages/add_top_contact.json" || lastForm.Get("uids") != "123456" || res.(object)["pinned"] != true {
		t.Fatalf("unexpected pin DM result: path=%q form=%v res=%+v", lastPath, lastForm, res)
	}

	// 2. Unpin group.
	res, err = s.setConversationPin(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/conversations/pin", map[string]string{"accountId": "acc-1"}, object{
		"targetType": "group", "targetId": "476171", "pinned": false,
	}))
	if err != nil {
		t.Fatalf("unpin group failed: %v", err)
	}
	if lastPath != "/webim/2/direct_messages/delete_top_contact.json" || lastForm.Get("chat_ids") != "476171" || res.(object)["pinned"] != false {
		t.Fatalf("unexpected unpin group result: path=%q form=%v res=%+v", lastPath, lastForm, res)
	}

	// 3. Pin validation + upstream result=false rejection.
	if _, err := s.setConversationPin(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/conversations/pin", map[string]string{"accountId": "acc-1"}, object{
		"targetType": "other", "targetId": "123", "pinned": true,
	})); err == nil {
		t.Fatal("expected error for invalid targetType")
	}
	rejectNext.Store(true)
	if _, err := s.setConversationPin(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/conversations/pin", map[string]string{"accountId": "acc-1"}, object{
		"targetType": "dm", "targetId": "123456", "pinned": true,
	})); err == nil {
		t.Fatal("expected error when upstream returns result=false")
	} else {
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 422 {
			t.Fatalf("expected 422 for result=false, got %+v", err)
		}
	}
	rejectNext.Store(false)

	// 4. GET group notification setting (unmuted, muted, nested data.switch).
	switchMode.Store(0)
	res, err = s.getGroupNotificationSetting(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/groups/476171/notification-setting", map[string]string{"accountId": "acc-1", "groupId": "476171"}, nil))
	if err != nil || res.(object)["muted"] != false {
		t.Fatalf("expected muted=false for switch=1, got res=%+v err=%v", res, err)
	}
	switchMode.Store(1)
	res, err = s.getGroupNotificationSetting(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/groups/476171/notification-setting", map[string]string{"accountId": "acc-1", "groupId": "476171"}, nil))
	if err != nil || res.(object)["muted"] != true {
		t.Fatalf("expected muted=true for switch=0, got res=%+v err=%v", res, err)
	}
	switchMode.Store(2)
	res, err = s.getGroupNotificationSetting(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/groups/476171/notification-setting", map[string]string{"accountId": "acc-1", "groupId": "476171"}, nil))
	if err != nil || res.(object)["muted"] != false {
		t.Fatalf("expected muted=false for nested switch=true, got res=%+v err=%v", res, err)
	}

	// 5. POST group notification setting (mute & unmute).
	res, err = s.setGroupNotificationSetting(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/groups/476171/notification-setting", map[string]string{"accountId": "acc-1", "groupId": "476171"}, object{"muted": true}))
	if err != nil || lastPath != "/webim/groupchat/update_user_settings.json" || lastForm.Get("id") != "476171" || lastForm.Get("user_custom_msg_setting") != "0" || res.(object)["muted"] != true {
		t.Fatalf("unexpected mute result: path=%q form=%v res=%+v err=%v", lastPath, lastForm, res, err)
	}
	res, err = s.setGroupNotificationSetting(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/groups/476171/notification-setting", map[string]string{"accountId": "acc-1", "groupId": "476171"}, object{"muted": false}))
	if err != nil || lastForm.Get("user_custom_msg_setting") != "1" || res.(object)["muted"] != false {
		t.Fatalf("unexpected unmute result: form=%v res=%+v err=%v", lastForm, res, err)
	}
}

func TestWebIMDirectMessageBlockAndDestroy(t *testing.T) {
	var seenPaths []string
	var lastForm url.Values

	s, cleanup := setupWebIMTestEnv(t, func(w http.ResponseWriter, r *http.Request) {
		seenPaths = append(seenPaths, r.Method+" "+r.URL.Path)
		if r.Method == http.MethodPost {
			_ = r.ParseForm()
			lastForm = r.Form
			w.Write(jsonBytes(object{"result": true}))
			return
		}
		switch r.URL.Path {
		case "/webim/2/direct_messages/block/check_batch.json":
			w.Write(jsonBytes(object{
				"1001": object{"blocked": true, "blocked_interactive": false},
				"1002": object{"blocked": false, "blocked_interactive": true},
			}))
		case "/webim/2/direct_messages/public/block_query.json":
			w.Write(jsonBytes(object{"result": true}))
		default:
			http.NotFound(w, r)
		}
	})
	defer cleanup()

	// 1. Check block status with uids + includePublic=1.
	res, err := s.checkDirectMessageBlock(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/direct-messages/block-status?uids=1001,1002&includePublic=1", map[string]string{"accountId": "acc-1"}, nil))
	if err != nil {
		t.Fatalf("checkDirectMessageBlock failed: %v", err)
	}
	resMap := res.(object)
	users := resMap["users"].(object)
	u1001 := users["1001"].(object)
	u1002 := users["1002"].(object)
	if u1001["blocked"] != true || u1001["blockedInteractive"] != false || u1002["blocked"] != false || u1002["blockedInteractive"] != true || resMap["publicBlocked"] != true {
		t.Fatalf("unexpected block status: %+v", resMap)
	}

	// 2. Check block status invalid uids -> 400.
	if _, err := s.checkDirectMessageBlock(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/direct-messages/block-status?uids=bad", map[string]string{"accountId": "acc-1"}, nil)); err == nil {
		t.Fatal("expected error for invalid uids query")
	}

	// 3. Block batch (deduplicated) & unblock batch.
	res, err = s.setDirectMessageBlock(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/direct-messages/block", map[string]string{"accountId": "acc-1"}, object{
		"uids": []any{"1001", "1002", "1001"}, "blocked": true,
	}))
	if err != nil {
		t.Fatalf("setDirectMessageBlock(true) failed: %v", err)
	}
	if lastForm.Get("uids") != "1001,1002" || seenPaths[len(seenPaths)-1] != "POST /webim/2/direct_messages/block_batch.json" {
		t.Fatalf("unexpected block_batch call: paths=%v form=%v", seenPaths, lastForm)
	}
	if uidsOut := res.(object)["uids"].([]string); len(uidsOut) != 2 {
		t.Fatalf("expected 2 deduped uids, got %+v", uidsOut)
	}

	res, err = s.setDirectMessageBlock(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/direct-messages/block", map[string]string{"accountId": "acc-1"}, object{
		"uids": []any{"1001"}, "blocked": false,
	}))
	if err != nil || seenPaths[len(seenPaths)-1] != "POST /webim/2/direct_messages/unblock_batch.json" || res.(object)["blocked"] != false {
		t.Fatalf("unexpected unblock_batch call: paths=%v res=%+v err=%v", seenPaths, res, err)
	}

	// 4. Public block-all & unblock-all.
	res, err = s.setPublicDirectMessageBlock(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/direct-messages/public/block-all", map[string]string{"accountId": "acc-1"}, object{"blocked": true}))
	if err != nil || seenPaths[len(seenPaths)-1] != "POST /webim/2/direct_messages/public/block_all.json" || res.(object)["blocked"] != true {
		t.Fatalf("unexpected public block_all: paths=%v res=%+v err=%v", seenPaths, res, err)
	}
	res, err = s.setPublicDirectMessageBlock(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/direct-messages/public/block-all", map[string]string{"accountId": "acc-1"}, object{"blocked": false}))
	if err != nil || seenPaths[len(seenPaths)-1] != "POST /webim/2/direct_messages/public/unblock_all.json" || res.(object)["blocked"] != false {
		t.Fatalf("unexpected public unblock_all: paths=%v res=%+v err=%v", seenPaths, res, err)
	}

	// 5. Destroy single DM & destroy-all public DMs.
	res, err = s.deleteDirectMessage(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/direct-messages/555001/destroy", map[string]string{"accountId": "acc-1", "messageId": "555001"}, nil))
	if err != nil || seenPaths[len(seenPaths)-1] != "POST /webim/2/direct_messages/destroy.json" || lastForm.Get("id") != "555001" || res.(object)["mid"] != "555001" {
		t.Fatalf("unexpected destroy DM: paths=%v form=%v res=%+v err=%v", seenPaths, lastForm, res, err)
	}
	res, err = s.destroyAllPublicDirectMessages(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/direct-messages/public/destroy-all", map[string]string{"accountId": "acc-1"}, nil))
	if err != nil || seenPaths[len(seenPaths)-1] != "POST /webim/2/direct_messages/public/destroy_all.json" || res.(object)["ok"] != true {
		t.Fatalf("unexpected destroy_all public DM: paths=%v res=%+v err=%v", seenPaths, res, err)
	}
}

func TestWebIMLiveRefetchAndShortURL(t *testing.T) {
	var singleBare atomic.Bool
	var emptyShortURL atomic.Bool
	var lastQuery url.Values

	s, cleanup := setupWebIMTestEnv(t, func(w http.ResponseWriter, r *http.Request) {
		lastQuery = r.URL.Query()
		switch r.URL.Path {
		case "/webim/groupchat/query_message.json":
			msg := object{
				"idstr":      "70001",
				"from_uid":   "8001",
				"content":    "单条消息内容",
				"time":       1700000100,
				"media_type": 0,
				"from_user":  object{"idstr": "8001", "screen_name": "群友A", "avatar_hd": "https://tvax1.sinaimg.cn/u.jpg"},
			}
			if singleBare.Load() {
				w.Write(jsonBytes(msg))
			} else {
				w.Write(jsonBytes(object{"message": msg}))
			}
		case "/webim/groupchat/batch_query_messages.json":
			w.Write(jsonBytes(object{
				"messages": []any{
					object{"idstr": "70001", "from_uid": "8001", "content": "第一条", "time": 1700000100},
					object{"idstr": "70002", "from_uid": "8002", "content": "第二条", "time": 1700000200},
				},
			}))
		case "/webim/2/direct_messages/show_batch.json":
			w.Write(jsonBytes(object{
				"direct_messages": []any{
					object{
						"idstr":              "80001",
						"sender_id":          "12345",
						"sender_screen_name": "私信好友",
						"recipient_id":       "999001",
						"text":               "重拉私信",
						"time":               1700000300,
						"media_type":         1,
						"att_ids":            []any{"fid-999"},
					},
				},
			}))
		case "/webim/2/short_url/info.json":
			if emptyShortURL.Load() {
				w.Write(jsonBytes(object{"urls": []any{}}))
				return
			}
			w.Write(jsonBytes(object{
				"urls": []any{
					object{
						"url_short":   "https://t.cn/A6Test123",
						"url_long":    "https://weibo.com/detail/50001",
						"title":       "微博正文",
						"description": "简介",
						"type":        0,
						"result":      true,
					},
				},
			}))
		default:
			http.NotFound(w, r)
		}
	})
	defer cleanup()

	// 1. Group single refetch (wrapped).
	res, err := s.fetchGroupMessagesLive(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/groups/grp-1/messages/fetch-live", map[string]string{"accountId": "acc-1", "groupId": "grp-1"}, object{
		"messageIds": []any{"70001"},
	}))
	if err != nil {
		t.Fatalf("single group refetch failed: %v", err)
	}
	msgs := res.(object)["messages"].([]object)
	if len(msgs) != 1 || msgs[0]["messageId"] != "70001" || msgs[0]["senderName"] != "群友A" || msgs[0]["senderAvatarUrl"] != "https://tvax1.sinaimg.cn/u.jpg" || lastQuery.Get("mid") != "70001" {
		t.Fatalf("unexpected single group refetch: msgs=%+v query=%v", msgs, lastQuery)
	}

	// 2. Group single refetch (bare top-level message object).
	singleBare.Store(true)
	res, err = s.fetchGroupMessagesLive(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/groups/grp-1/messages/fetch-live", map[string]string{"accountId": "acc-1", "groupId": "grp-1"}, object{
		"messageIds": []any{"70001"},
	}))
	if err != nil || len(res.(object)["messages"].([]object)) != 1 {
		t.Fatalf("bare single group refetch failed: res=%+v err=%v", res, err)
	}

	// 3. Group batch refetch.
	res, err = s.fetchGroupMessagesLive(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/groups/grp-1/messages/fetch-live", map[string]string{"accountId": "acc-1", "groupId": "grp-1"}, object{
		"messageIds": []any{"70001", "70002"},
	}))
	if err != nil {
		t.Fatalf("batch group refetch failed: %v", err)
	}
	msgs = res.(object)["messages"].([]object)
	if len(msgs) != 2 || lastQuery.Get("mids") != "70001,70002" {
		t.Fatalf("unexpected batch group refetch: msgs=%+v query=%v", msgs, lastQuery)
	}

	// 4. DM live refetch.
	res, err = s.fetchDirectMessagesLive(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/direct-messages/fetch-live", map[string]string{"accountId": "acc-1"}, object{
		"messageIds": []any{"80001"},
	}))
	if err != nil {
		t.Fatalf("DM live refetch failed: %v", err)
	}
	dmMsgs := res.(object)["messages"].([]object)
	if len(dmMsgs) != 1 || dmMsgs[0]["messageId"] != "80001" || dmMsgs[0]["content"] != "重拉私信" || lastQuery.Get("dmids") != "80001" {
		t.Fatalf("unexpected DM live refetch: msgs=%+v query=%v", dmMsgs, lastQuery)
	}

	// 5. Resolve t.cn short URL.
	res, err = s.resolveShortUrl(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/short-url/info?url=https://t.cn/A6Test123", map[string]string{"accountId": "acc-1"}, nil))
	if err != nil {
		t.Fatalf("resolveShortUrl failed: %v", err)
	}
	info := res.(object)
	if info["urlLong"] != "https://weibo.com/detail/50001" || info["title"] != "微博正文" || info["result"] != true {
		t.Fatalf("unexpected short url info: %+v", info)
	}

	// 6. Invalid short URL -> 400 INVALID_SHORT_URL.
	if _, err := s.resolveShortUrl(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/short-url/info?url=https://example.com/abc", map[string]string{"accountId": "acc-1"}, nil)); err == nil {
		t.Fatal("expected error for non-t.cn URL")
	} else {
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 400 || ae.code != "INVALID_SHORT_URL" {
			t.Fatalf("expected 400 INVALID_SHORT_URL, got %+v", err)
		}
	}

	// 7. Empty urls array -> 404 SHORT_URL_NOT_FOUND (must NOT panic).
	emptyShortURL.Store(true)
	if _, err := s.resolveShortUrl(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/short-url/info?url=https://t.cn/A6Missing", map[string]string{"accountId": "acc-1"}, nil)); err == nil {
		t.Fatal("expected 404 for empty urls response")
	} else {
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 404 || ae.code != "SHORT_URL_NOT_FOUND" {
			t.Fatalf("expected 404 SHORT_URL_NOT_FOUND, got %+v", err)
		}
	}
}

func TestWebIMEmojiSyncAndManifestPersistence(t *testing.T) {
	var syncRound atomic.Int32

	s, cleanup := setupWebIMTestEnv(t, func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/webim/emotions.json" {
			http.NotFound(w, r)
			return
		}
		if syncRound.Load() == 0 {
			w.Write(jsonBytes([]any{
				object{"phrase": "[微笑]", "url": "//face.t.sinajs.cn/t4/appstyle/expression/ext/normal/e3/2018new_weixioa02_org.png"},
				object{"phrase": "[狗头]", "icon": "http://img.t.sinajs.cn/t3/style/images/common/face/emimage/doge.png"},
				object{"phrase": "[恶意]", "url": "https://evil.example.com/x.png"},
				object{"phrase": "[bad\nname]", "url": "https://face.t.sinajs.cn/bad.png"},
			}))
		} else {
			w.Write(jsonBytes([]any{
				object{"phrase": "[微笑]", "url": "https://face.t.sinajs.cn/t4/appstyle/expression/ext/normal/e3/2018new_weixioa02_org.png"},
				object{"phrase": "[赞]", "url": "https://h5.sinaimg.cn/m/emoticon/icon/default/d_zan.png"},
			}))
		}
	})
	defer cleanup()

	// 1. Before sync -> empty manifest.
	initial, err := s.emojiManifest(makeWebIMRequest("GET", "/api/ui/emojis/manifest", nil, nil))
	if err != nil {
		t.Fatalf("initial emojiManifest failed: %v", err)
	}
	if initial.(object)["count"] != 0 || initial.(object)["updatedAt"] != (*int64)(nil) {
		t.Fatalf("expected empty initial manifest, got %+v", initial)
	}

	// 2. First sync -> keeps only allowed sinajs/sinaimg URLs normalized to https.
	res, err := s.syncWeiboEmojis(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/emojis/sync", map[string]string{"accountId": "acc-1"}, nil))
	if err != nil {
		t.Fatalf("first syncWeiboEmojis failed: %v", err)
	}
	resMap := res.(object)
	emojis := resMap["emojis"].(map[string]string)
	if resMap["ok"] != true || resMap["total"] != 2 || resMap["added"] != 2 {
		t.Fatalf("unexpected first sync summary: %+v", resMap)
	}
	if emojis["微笑"] != "https://face.t.sinajs.cn/t4/appstyle/expression/ext/normal/e3/2018new_weixioa02_org.png" ||
		emojis["狗头"] != "https://img.t.sinajs.cn/t3/style/images/common/face/emimage/doge.png" {
		t.Fatalf("unexpected normalized emoji URLs: %+v", emojis)
	}
	if _, hasEvil := emojis["恶意"]; hasEvil {
		t.Fatalf("disallowed host must be filtered out: %+v", emojis)
	}

	// 3. Second sync merges with previous entries and reports added=1, total=3.
	syncRound.Store(1)
	res, err = s.syncWeiboEmojis(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/emojis/sync", map[string]string{"accountId": "acc-1"}, nil))
	if err != nil {
		t.Fatalf("second syncWeiboEmojis failed: %v", err)
	}
	resMap = res.(object)
	if resMap["total"] != 3 || resMap["added"] != 1 {
		t.Fatalf("expected merged total=3 added=1, got %+v", resMap)
	}

	// 4. Cold Server reading from the persisted manifest file gets all 3 emojis.
	rawDisk, err := os.ReadFile(s.emojiManifestPath)
	if err != nil {
		t.Fatalf("manifest file not persisted: %v", err)
	}
	var diskState emojiManifestState
	if err := json.Unmarshal(rawDisk, &diskState); err != nil || len(diskState.Emojis) != 3 {
		t.Fatalf("unexpected persisted manifest JSON: %s (err=%v)", string(rawDisk), err)
	}
	cold := &Server{emojiManifestPath: s.emojiManifestPath}
	loaded, err := cold.emojiManifest(makeWebIMRequest("GET", "/api/ui/emojis/manifest", nil, nil))
	if err != nil || loaded.(object)["count"] != 3 {
		t.Fatalf("cold emojiManifest failed: loaded=%+v err=%v", loaded, err)
	}
}

func TestWebIMEmojiSyncConcurrentNoLostUpdates(t *testing.T) {
	var round atomic.Int32
	s, cleanup := setupWebIMTestEnv(t, func(w http.ResponseWriter, r *http.Request) {
		n := round.Add(1)
		if n%2 == 0 {
			w.Write(jsonBytes([]any{object{"phrase": "[微笑]", "url": "https://face.t.sinajs.cn/a.png"}}))
		} else {
			w.Write(jsonBytes([]any{object{"phrase": "[赞]", "url": "https://h5.sinaimg.cn/b.png"}}))
		}
	})
	defer cleanup()

	var wg sync.WaitGroup
	for i := 0; i < 6; i++ {
		wg.Add(2)
		go func() {
			defer wg.Done()
			if _, err := s.syncWeiboEmojis(makeWebIMRequest("POST", "/api/ui/accounts/acc-1/emojis/sync", map[string]string{"accountId": "acc-1"}, nil)); err != nil {
				t.Errorf("syncWeiboEmojis error: %v", err)
			}
		}()
		go func() {
			defer wg.Done()
			if _, err := s.emojiManifest(makeWebIMRequest("GET", "/api/ui/emojis/manifest", nil, nil)); err != nil {
				t.Errorf("emojiManifest error: %v", err)
			}
		}()
	}
	wg.Wait()
	final := s.readEmojiManifestState()
	if final.Emojis["微笑"] == "" || final.Emojis["赞"] == "" {
		t.Fatalf("expected both emojis preserved after concurrent syncs, got %+v", final.Emojis)
	}
}

func TestWebIMExtrasSessionAndUpstreamErrors(t *testing.T) {
	var upstreamMode atomic.Int32

	s, cleanup := setupWebIMTestEnv(t, func(w http.ResponseWriter, r *http.Request) {
		switch upstreamMode.Load() {
		case 1:
			w.WriteHeader(401)
			w.Write([]byte("unauthorized"))
		case 2:
			w.Write(jsonBytes(object{"error": "Expired token", "error_code": 21327}))
		case 3:
			w.WriteHeader(400)
			w.Write(jsonBytes(object{"error": "miss required parameter", "error_code": 10016}))
		case 4:
			w.WriteHeader(500)
			w.Write([]byte("internal error"))
		}
	})
	defer cleanup()

	checkErr := func(name string, err error, wantStatus int, wantCode string) {
		t.Helper()
		var ae apiError
		if !errors.As(err, &ae) || ae.status != wantStatus || ae.code != wantCode {
			t.Fatalf("%s: got %#v (err=%v), want status=%d code=%s", name, ae, err, wantStatus, wantCode)
		}
	}

	_, err := s.listBilateralFriends(makeWebIMRequest("GET", "/api/ui/accounts/archived-acc/friends/bilateral", map[string]string{"accountId": "archived-acc"}, nil))
	checkErr("archived", err, 400, "ACCOUNT_ARCHIVED")

	_, err = s.listBilateralFriends(makeWebIMRequest("GET", "/api/ui/accounts/nocookie-acc/friends/bilateral", map[string]string{"accountId": "nocookie-acc"}, nil))
	checkErr("nocookie", err, 400, "DM_COOKIES_REQUIRED")

	_, err = s.listBilateralFriends(makeWebIMRequest("GET", "/api/ui/accounts/missing-acc/friends/bilateral", map[string]string{"accountId": "missing-acc"}, nil))
	checkErr("missing", err, 404, "ACCOUNT_NOT_FOUND")

	upstreamMode.Store(1)
	_, err = s.listBilateralFriends(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/friends/bilateral", map[string]string{"accountId": "acc-1"}, nil))
	checkErr("http-401", err, 400, "WEIBO_SESSION_EXPIRED")

	upstreamMode.Store(2)
	_, err = s.listBilateralFriends(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/friends/bilateral", map[string]string{"accountId": "acc-1"}, nil))
	checkErr("code-21327", err, 400, "WEIBO_SESSION_EXPIRED")

	upstreamMode.Store(3)
	_, err = s.listBilateralFriends(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/friends/bilateral", map[string]string{"accountId": "acc-1"}, nil))
	checkErr("code-10016", err, 422, "WEIBO_UPSTREAM_REJECTED")

	upstreamMode.Store(4)
	_, err = s.listBilateralFriends(makeWebIMRequest("GET", "/api/ui/accounts/acc-1/friends/bilateral", map[string]string{"accountId": "acc-1"}, nil))
	checkErr("http-500", err, 502, "DM_UPSTREAM_FAILED")
}

func TestWebIMExtrasContractSchemasAndRoutes(t *testing.T) {
	docsDir, err := filepath.Abs(filepath.Join("..", "..", "dist", "viewer-docs"))
	if err != nil {
		t.Fatal(err)
	}
	t.Chdir(t.TempDir())

	allGroups := "messages,chat-write,media"
	cfg := workerconfig.Application{Config: workerconfig.Config{Timezone: "Asia/Shanghai"}}
	s, err := New(nil, cfg, allGroups, "", "", "", docsDir, false)
	if err != nil {
		t.Fatalf("viewer.New failed: %v", err)
	}
	defer s.Close()

	// Verify all 16 v1 routes (both /api/ui and /api/v1) + /api/ui/emojis/manifest are registered.
	expectedRoutes := []struct{ method, path string }{
		{"POST", "/api/ui/accounts/acc1/direct-messages/50001/recall"},
		{"POST", "/api/v1/accounts/acc1/direct-messages/50001/recall"},
		{"POST", "/api/ui/accounts/acc1/direct-messages/video"},
		{"POST", "/api/v1/accounts/acc1/direct-messages/video"},
		{"GET", "/api/ui/accounts/acc1/friends/bilateral"},
		{"GET", "/api/v1/accounts/acc1/friends/bilateral"},
		{"GET", "/api/ui/accounts/acc1/weibo-users/lookup"},
		{"GET", "/api/v1/accounts/acc1/weibo-users/lookup"},
		{"POST", "/api/ui/accounts/acc1/conversations/pin"},
		{"POST", "/api/v1/accounts/acc1/conversations/pin"},
		{"GET", "/api/ui/accounts/acc1/groups/grp1/notification-setting"},
		{"GET", "/api/v1/accounts/acc1/groups/grp1/notification-setting"},
		{"POST", "/api/ui/accounts/acc1/groups/grp1/notification-setting"},
		{"POST", "/api/v1/accounts/acc1/groups/grp1/notification-setting"},
		{"GET", "/api/ui/accounts/acc1/direct-messages/block-status"},
		{"GET", "/api/v1/accounts/acc1/direct-messages/block-status"},
		{"POST", "/api/ui/accounts/acc1/direct-messages/block"},
		{"POST", "/api/v1/accounts/acc1/direct-messages/block"},
		{"POST", "/api/ui/accounts/acc1/direct-messages/public/block-all"},
		{"POST", "/api/v1/accounts/acc1/direct-messages/public/block-all"},
		{"POST", "/api/ui/accounts/acc1/direct-messages/50001/destroy"},
		{"POST", "/api/v1/accounts/acc1/direct-messages/50001/destroy"},
		{"POST", "/api/ui/accounts/acc1/direct-messages/public/destroy-all"},
		{"POST", "/api/v1/accounts/acc1/direct-messages/public/destroy-all"},
		{"POST", "/api/ui/accounts/acc1/groups/grp1/messages/fetch-live"},
		{"POST", "/api/v1/accounts/acc1/groups/grp1/messages/fetch-live"},
		{"POST", "/api/ui/accounts/acc1/direct-messages/fetch-live"},
		{"POST", "/api/v1/accounts/acc1/direct-messages/fetch-live"},
		{"GET", "/api/ui/accounts/acc1/short-url/info"},
		{"GET", "/api/v1/accounts/acc1/short-url/info"},
		{"POST", "/api/ui/accounts/acc1/emojis/sync"},
		{"POST", "/api/v1/accounts/acc1/emojis/sync"},
		{"GET", "/api/ui/emojis/manifest"},
	}
	for _, rt := range expectedRoutes {
		req := httptest.NewRequest(rt.method, rt.path, nil)
		if _, pattern := s.mux.Handler(req); pattern == "" {
			t.Errorf("route %s %s not registered on mux", rt.method, rt.path)
		}
	}

	// Verify key contract validations via s.schemas.
	cLookup := s.schemas["GET /api/v1/accounts/:accountId/weibo-users/lookup"]
	if err := cLookup.validate(makeWebIMRequest("GET", "/api/v1/accounts/acc1/weibo-users/lookup", map[string]string{"accountId": "acc1"}, nil)); err == nil {
		t.Error("expected lookupWeiboUser schema to reject empty querystring (minProperties: 1)")
	}

	cRecall := s.schemas["POST /api/v1/accounts/:accountId/direct-messages/:messageId/recall"]
	if err := cRecall.validate(makeWebIMRequest("POST", "/api/v1/accounts/acc1/direct-messages/not-num/recall", map[string]string{"accountId": "acc1", "messageId": "not-num"}, nil)); err == nil {
		t.Error("expected recallDirectMessage schema to reject non-numeric messageId")
	}

	cShort := s.schemas["GET /api/v1/accounts/:accountId/short-url/info"]
	if err := cShort.validate(makeWebIMRequest("GET", "/api/v1/accounts/acc1/short-url/info?url=https://evil.com/x", map[string]string{"accountId": "acc1"}, nil)); err == nil {
		t.Error("expected resolveShortUrl schema to reject non-t.cn url")
	}

	cPin := s.schemas["POST /api/v1/accounts/:accountId/conversations/pin"]
	pinReq := httptest.NewRequest("POST", "/api/v1/accounts/acc1/conversations/pin", strings.NewReader(`{"targetType":"invalid","targetId":"123","pinned":true}`))
	pinReq.Header.Set("Content-Type", "application/json")
	pinReq.SetPathValue("accountId", "acc1")
	if err := cPin.validate(&request{Request: pinReq, routeMethod: "POST", q: url.Values{}, w: httptest.NewRecorder()}); err == nil {
		t.Error("expected setConversationPin schema to reject invalid targetType")
	}
}
