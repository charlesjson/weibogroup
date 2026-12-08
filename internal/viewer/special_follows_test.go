package viewer

import (
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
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
