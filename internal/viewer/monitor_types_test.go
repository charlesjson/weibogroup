package viewer

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
)

func TestMonitorMessageTypesValidationAndContracts(t *testing.T) {
	t.Run("normalizeRule accepts messageTypes without keywords", func(t *testing.T) {
		draft, msg := normalizeRule(object{
			"platform":     "telegram",
			"targetId":     float64(1),
			"messageTypes": []any{"red_envelope", "IMAGE", "red_envelope"},
		}, false)
		if msg != "" {
			t.Fatalf("unexpected validation error: %s", msg)
		}
		got, _ := draft["messageTypes"].([]string)
		if !slices.Equal(got, []string{"red_envelope", "image"}) {
			t.Fatalf("got normalized messageTypes %#v, want [red_envelope image]", got)
		}
	})

	t.Run("normalizeRule rejects unknown messageTypes and empty conditions", func(t *testing.T) {
		_, msg := normalizeRule(object{
			"messageTypes": []any{"unknown_kind"},
		}, false)
		if !strings.Contains(msg, "不支持的消息类型") {
			t.Fatalf("expected unsupported type error, got %q", msg)
		}

		_, emptyMsg := normalizeRule(object{
			"name": "empty",
		}, false)
		if emptyMsg == "" {
			t.Fatal("expected error when keywords, messageTypes, and senders are all empty")
		}
	})

	t.Run("monitorValidate allows messageTypes without keywords", func(t *testing.T) {
		if err := monitorValidate(object{"messageTypes": []string{"red_envelope"}}, nil); err != nil {
			t.Fatalf("expected monitorValidate to allow messageTypes-only rule: %v", err)
		}
		if err := monitorValidate(object{"name": "only-name"}, nil); err == nil {
			t.Fatal("expected monitorValidate to reject rule with no condition")
		}
	})

	t.Run("request contracts validate messageTypes across admin and public APIs", func(t *testing.T) {
		contracts, err := loadRequestContracts()
		if err != nil {
			t.Fatalf("loadRequestContracts: %v", err)
		}
		for _, tc := range []struct {
			route   string
			method  string
			path    string
			body    string
			wantErr bool
		}{
			{
				route:  "POST /api/admin/rules",
				method: http.MethodPost,
				path:   "/api/admin/rules",
				body:   `{"targetId":1,"messageTypes":["red_envelope"]}`,
			},
			{
				route:   "POST /api/admin/rules",
				method:  http.MethodPost,
				path:    "/api/admin/rules",
				body:    `{"targetId":1,"messageTypes":["bogus"]}`,
				wantErr: true,
			},
			{
				route:  "PATCH /api/admin/rules/:id",
				method: http.MethodPatch,
				path:   "/api/admin/rules/5",
				body:   `{"messageTypes":["red_envelope","video"]}`,
			},
			{
				route:  "POST /api/v1/monitor-rules",
				method: http.MethodPost,
				path:   "/api/v1/monitor-rules",
				body:   `{"platform":"telegram","destinations":[{"targetId":1}],"messageTypes":["red_envelope"]}`,
			},
			{
				route:   "POST /api/v1/monitor-rules",
				method:  http.MethodPost,
				path:    "/api/v1/monitor-rules",
				body:    `{"platform":"telegram","destinations":[{"targetId":1}],"messageTypes":["red_envelope","red_envelope"]}`,
				wantErr: true,
			},
			{
				route:  "PATCH /api/v1/monitor-rules/:id",
				method: http.MethodPatch,
				path:   "/api/v1/monitor-rules/5",
				body:   `{"messageTypes":["red_envelope"]}`,
			},
		} {
			c, ok := contracts[tc.route]
			if !ok {
				t.Fatalf("missing contract %s", tc.route)
			}
			req := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			req.Header.Set("Content-Type", "application/json")
			if strings.Contains(tc.route, ":id") {
				req.SetPathValue("id", "5")
			}
			err := c.validate(&request{Request: req, routeMethod: tc.method, q: req.URL.Query()})
			if tc.wantErr && err == nil {
				t.Fatalf("%s: expected error, got nil", tc.route)
			}
			if !tc.wantErr && err != nil {
				t.Fatalf("%s: unexpected error: %v", tc.route, err)
			}
		}
	})
}

func TestProfileObjectAndMonitorRuleJSONTypes(t *testing.T) {
	sc := 4
	raw, err := json.Marshal(profileObject(UserProfileRow{UID: "123", SunshineCredit: &sc}))
	if err != nil {
		t.Fatalf("marshal profileObject: %v", err)
	}
	var decoded map[string]any
	if err := json.Unmarshal(raw, &decoded); err != nil {
		t.Fatalf("unmarshal profileObject: %v", err)
	}
	if num, ok := decoded["sunshineCredit"].(float64); !ok || num != 4 {
		t.Fatalf("expected numeric sunshineCredit=4, got %#v (%T)", decoded["sunshineCredit"], decoded["sunshineCredit"])
	}

	ruleObj := monitorRule(object{"id": 1, "messageTypes": []string{"red_envelope"}})
	if _, ok := ruleObj["messageTypes"]; !ok {
		t.Fatalf("expected monitorRule to project messageTypes, got %#v", ruleObj)
	}
}
