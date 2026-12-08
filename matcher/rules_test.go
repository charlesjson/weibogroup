package main

import (
	"slices"
	"testing"
	"time"
)

func TestMatch(t *testing.T) {
	engine := newRegexEngine()
	defer engine.close()
	r := rule{Keywords: []string{`(?<=价格)(\d+)\1`, `[`, `^😀..$`}, MatchType: "regex", IngestSources: []string{"realtime"}}
	e := event{Account: "a", Group: "g", Source: "realtime"}
	p := parsePayload(`{"content":" 价格1212 ","senderUid":123}`)
	if p.SenderUID != "123" || !slices.Equal(r.match(e, p, engine), r.Keywords[:1]) {
		t.Fatal("ECMAScript match or numeric sender lost")
	}
	r.SourceSenderNames = []string{"Alice"}
	p.SenderName = "alice"
	if r.match(e, p, engine) != nil {
		t.Fatal("UID takes precedence over fallback name")
	}
	p.SenderUID = ""
	r.Keywords = nil
	if r.match(e, p, engine) == nil {
		t.Fatal("sender-only result missing")
	}
	r.SourceGroups = []string{"another"}
	if r.match(e, p, engine) != nil {
		t.Fatal("wrong group matched")
	}
}

func TestDeliveryPolicy(t *testing.T) {
	zone, err := time.LoadLocation("Asia/Shanghai")
	if err != nil {
		t.Fatal(err)
	}
	now := time.Date(2026, 11, 18, 23, 30, 0, 0, zone)
	for _, s := range []strategy{{"silentFrom": "23:00", "silentTo": "07:00"}, {"throttleSec": "60"}, {"maxPerHour": 2}} {
		if s.allows(now, now.Unix()-10, 2) {
			t.Fatalf("should suppress %v", s)
		}
	}
	if !(strategy{"silentFrom": "23", "silentTo": "23"}).allows(now, 0, 0) {
		t.Fatal("equal endpoints should disable silent hours")
	}
}

func TestDecodeRuleListsAndEmptyStrategy(t *testing.T) {
	uids := decodeStringList([]byte(`[1654134123, null, " 9988776655 "]`))
	if !slices.Equal(uids, []string{"1654134123", "9988776655"}) {
		t.Fatalf("unexpected decoded UIDs: %#v", uids)
	}
	if p, err := decodeStrategy(nil); err != nil || p != nil {
		t.Fatalf("empty strategy failed: %v %v", p, err)
	}
	if p, err := decodeStrategy([]byte("  ")); err != nil || p != nil {
		t.Fatalf("whitespace strategy failed: %v %v", p, err)
	}
}
