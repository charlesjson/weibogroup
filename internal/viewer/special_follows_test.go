package viewer

import (
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
)

func TestValidateSpecialFollowInput(t *testing.T) {
	uid, alias, err := validateSpecialFollowInput(" 5394206608 ", " 特别关注备注 ", true)
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if uid != "5394206608" || alias != "特别关注备注" {
		t.Fatalf("got uid=%q alias=%q", uid, alias)
	}

	cases := []struct {
		name       string
		uid, alias string
		wantCode   string
	}{
		{"empty uid", "   ", "", "INVALID_SPECIAL_FOLLOW_UID"},
		{"non-numeric uid", "alice", "", "INVALID_SPECIAL_FOLLOW_UID"},
		{"zero uid", "0", "", "INVALID_SPECIAL_FOLLOW_UID"},
		{"leading zero uid", "0123", "", "INVALID_SPECIAL_FOLLOW_UID"},
		{"multiline alias", "123456", "a\nb", "INVALID_SPECIAL_FOLLOW_ALIAS"},
		{"overlong alias", "123456", strings.Repeat("a", 61), "INVALID_SPECIAL_FOLLOW_ALIAS"},
	}
	for _, tc := range cases {
		_, _, err := validateSpecialFollowInput(tc.uid, tc.alias, true)
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 400 || ae.code != tc.wantCode {
			t.Fatalf("%s: got %#v (err=%v), want 400 %s", tc.name, ae, err, tc.wantCode)
		}
	}
}

func TestSpecialFollowEmptyShortCircuit(t *testing.T) {
	s := &Server{}
	req := httptest.NewRequest("GET", "/api/v1/accounts/acc1/groups/grp1/special-follows/unread", nil)
	req.SetPathValue("accountId", "acc1")
	req.SetPathValue("groupId", "grp1")
	r := &request{Request: req, routeMethod: "GET", owner: "o1", q: req.URL.Query(), w: httptest.NewRecorder()}

	resAny, err := s.groupUnreadSpecialFollows(r)
	if err != nil {
		t.Fatalf("groupUnreadSpecialFollows error: %v", err)
	}
	res := resAny.(object)
	if res["count"] != 0 || res["truncated"] != false {
		t.Fatalf("unexpected empty groupUnreadSpecialFollows result: %+v", res)
	}

	sumReq := httptest.NewRequest("GET", "/api/v1/special-follows/unread-summary", nil)
	sumR := &request{Request: sumReq, routeMethod: "GET", owner: "o1", q: sumReq.URL.Query(), w: httptest.NewRecorder()}
	sumAny, err := s.specialFollowUnreadSummary(sumR)
	if err != nil {
		t.Fatalf("specialFollowUnreadSummary error: %v", err)
	}
	sumRes := sumAny.(object)
	if len(sumRes["byGroup"].(object)) != 0 {
		t.Fatalf("expected empty summary byGroup, got %+v", sumRes)
	}
}

func TestSpecialFollowRouteSchemasLoaded(t *testing.T) {
	schemas, err := loadRequestContracts("../../dist/viewer-docs")
	if err != nil {
		t.Fatalf("loadRequestContracts failed: %v", err)
	}
	for _, key := range []string{
		"GET /api/admin/special-follows",
		"POST /api/admin/special-follows",
		"PATCH /api/admin/special-follows/:uid",
		"DELETE /api/admin/special-follows/:uid",
		"GET /api/v1/accounts/:accountId/groups/:groupId/special-follows/unread",
		"POST /api/v1/accounts/:accountId/groups/:groupId/special-follows/read",
		"GET /api/v1/special-follows/unread-summary",
	} {
		if _, ok := schemas[key]; !ok {
			t.Fatalf("missing contract %q", key)
		}
	}
	if err := schemas["POST /api/admin/special-follows"].Body.check(object{}, "body"); err == nil {
		t.Fatal("expected POST without uid to fail validation")
	}
	if err := schemas["PATCH /api/admin/special-follows/:uid"].Body.check(object{}, "body"); err == nil {
		t.Fatal("expected empty PATCH body to fail minProperties")
	}
}

func TestSpecialFollowReadReceipt(t *testing.T) {
	db, orm := openViewerSearchTestDB(t)
	cfg := workerconfig.Application{Config: workerconfig.Config{Timezone: "Asia/Shanghai"}}
	server, err := New(db, cfg, "messages,read-state", "", "", "", "../../dist/viewer-docs", false)
	if err != nil {
		t.Fatal(err)
	}
	defer server.Close()

	const owner, otherOwner, account, group, sender = "owner", "other", "100", "200", "300"
	const ownerToken, otherToken = "owner-token", "other-token"
	now := time.Now().Unix()
	passwordHash := "test-hash"
	for _, item := range []any{
		&models.AppUser{ID: owner, Username: owner, PasswordHash: &passwordHash, Role: "admin", Status: "active"},
		&models.AppUser{ID: otherOwner, Username: otherOwner, PasswordHash: &passwordHash, Role: "user", Status: "active"},
		&models.UserSession{UserID: owner, TokenHash: digest(ownerToken), ExpiresAt: now + 3600},
		&models.UserSession{UserID: otherOwner, TokenHash: digest(otherToken), ExpiresAt: now + 3600},
		&models.Account{AccountID: account, OwnerUserID: owner, ProfileDir: t.TempDir()},
		&models.Group{AccountID: account, GroupID: group, Name: "Follow group"},
		&models.SpecialFollow{OwnerUserID: owner, UID: sender, Enabled: true},
		&models.SpecialFollow{OwnerUserID: otherOwner, UID: sender, Enabled: true},
		&models.GroupReadPosition{OwnerUserID: owner, AccountID: account, GroupID: group, MessageID: "400", MessageTime: now},
	} {
		if err := orm.Create(item).Error; err != nil {
			t.Fatal(err)
		}
	}
	messageTime := now + 1
	senderUID, senderName := sender, "Followed sender"
	for _, id := range []string{"401", "402", "403"} {
		if err := orm.Create(&models.Message{
			AccountID: account, GroupID: group, MessageID: id, MessageTime: &messageTime,
			SenderUID: &senderUID, SenderName: &senderName, Source: "latest-poll", RawJSON: []byte("{}"),
		}).Error; err != nil {
			t.Fatal(err)
		}
	}

	const groupRoute = "/api/ui/accounts/" + account + "/groups/" + group + "/special-follows/"
	call := func(method, path, token, body string, status int, result any) {
		t.Helper()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.AddCookie(&http.Cookie{Name: "wg_session", Value: token})
		req.Header.Set("Content-Type", "application/json")
		response := httptest.NewRecorder()
		server.ServeHTTP(response, req)
		if response.Code != status {
			t.Fatalf("%s %s got %d, want %d: %s", method, path, response.Code, status, response.Body)
		}
		if result != nil {
			if err := json.Unmarshal(response.Body.Bytes(), result); err != nil {
				t.Fatal(err)
			}
		}
	}
	assertUnread := func(want ...string) {
		t.Helper()
		var detail struct {
			Count    int
			Messages []struct{ MessageID string }
		}
		var summary struct {
			ByGroup map[string]struct{ Count int }
		}
		call(http.MethodGet, groupRoute+"unread", ownerToken, "", 200, &detail)
		call(http.MethodGet, "/api/ui/special-follows/unread-summary?accountId="+account, ownerToken, "", 200, &summary)
		var ids []string
		for _, message := range detail.Messages {
			ids = append(ids, message.MessageID)
		}
		if detail.Count != len(want) || summary.ByGroup[group].Count != len(want) || !slices.Equal(ids, want) {
			t.Fatalf("group count %d, summary count %d, IDs %v, want %v", detail.Count, summary.ByGroup[group].Count, ids, want)
		}
	}

	assertUnread("401", "402", "403")
	call(http.MethodPost, groupRoute+"read", otherToken, `{"messageId":"402"}`, 404, nil)
	assertUnread("401", "402", "403")
	call(http.MethodPost, groupRoute+"read", ownerToken, `{"messageId":"402"}`, 200, nil)
	call(http.MethodPost, groupRoute+"read", ownerToken, `{"messageId":"402"}`, 200, nil)
	assertUnread("401", "403")
	var position models.GroupReadPosition
	if err := orm.Take(&position).Error; err != nil || position.MessageID != "400" {
		t.Fatalf("group read position changed: %+v, %v", position, err)
	}
}

func TestSpecialFollowOrderingAndReadCursor(t *testing.T) {
	if compareSpecialFollowMID("9", "10") >= 0 {
		t.Fatal("expected numeric MID comparison 9 < 10")
	}
	if compareSpecialFollowMID("999999", "abc") >= 0 {
		t.Fatal("expected numeric MID before non-numeric MID")
	}
	if compareSpecialFollowMID("01", "1") >= 0 {
		t.Fatal("expected raw-string tie-break for leading zeroes")
	}
	rp := &models.GroupReadPosition{MessageTime: 100, MessageID: "50"}
	t99 := int64(99)
	t100 := int64(100)
	t101 := int64(101)
	if isAfterReadPosition(&t99, "999", rp) {
		t.Fatal("older time must not be after read position")
	}
	if isAfterReadPosition(&t100, "50", rp) {
		t.Fatal("equal message_id must not be after read position")
	}
	if !isAfterReadPosition(&t100, "51", rp) {
		t.Fatal("same time with greater message_id must be after read position")
	}
	if !isAfterReadPosition(&t101, "1", rp) {
		t.Fatal("newer time must be after read position")
	}
	if !isAfterReadPosition(nil, "1", nil) {
		t.Fatal("nil read position must treat message as unread")
	}
}
