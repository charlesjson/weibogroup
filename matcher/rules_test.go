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

func TestClassifyMessageTypes(t *testing.T) {
	intPtr := func(v int) *int { return &v }

	// Genuine red envelope: media_type=13 without url_objects.
	if got := classifyMessageTypes(intPtr(13), nil, nil, 0, 0, "text", "", nil, false); !slices.Equal(got, []string{"red_envelope"}) {
		t.Fatalf("expected red_envelope, got %v", got)
	}
	// Red envelope embedded inside url_objects.
	reRaw := []byte(`{"url_objects":[{"object_type":"red_envelope"}]}`)
	if got := classifyMessageTypes(intPtr(13), nil, nil, 0, 0, "text", "", reRaw, false); !slices.Equal(got, []string{"red_envelope"}) {
		t.Fatalf("expected red_envelope from url_objects, got %v", got)
	}
	// Linked share card: media_type=13 with non-red-envelope url_objects must classify as link, NOT red_envelope.
	cardRaw := []byte(`{"url_objects":[{"url_ori":"http://t.cn/AX","info":{"url_long":"https://weibo.com/1/2"}}]}`)
	if got := classifyMessageTypes(intPtr(13), nil, nil, 0, 0, "text", "", cardRaw, false); !slices.Equal(got, []string{"link"}) {
		t.Fatalf("expected link for linked share card, got %v", got)
	}
	// Placeholder text identifies red envelope even when url_objects lacks markers.
	if got := classifyMessageTypes(intPtr(13), nil, nil, 0, 0, "text", "收到红包消息，请在手机上查看", cardRaw, false); !slices.Equal(got, []string{"red_envelope"}) {
		t.Fatalf("expected red_envelope for red-envelope placeholder content, got %v", got)
	}
	// Real Weibo red envelope card with url_objects must classify as red_envelope, NOT link.
	realRedRaw := []byte(`{"content":"收到红包消息，请在手机上查看","url_objects":[{"url_ori":"http://t.cn/AXH9RXvz","info":{"description":"@拾人牙慧的复读机的红包","page_pic":"https://img.t.sinajs.cn/t4/appstyle/red_envelope/images/mobile/new_red/card_icon140_new.png"}}]}`)
	if got := classifyMessageTypes(intPtr(13), nil, nil, 0, 0, "text", "", realRedRaw, false); !slices.Equal(got, []string{"red_envelope"}) {
		t.Fatalf("expected red_envelope for real Weibo red envelope card, got %v", got)
	}
	// Other media types + system + recall + audio asset + plain text.
	cases := []struct {
		name  string
		mt    *int
		type_ *int
		sys   int
		rec   int
		kind  string
		audio bool
		want  []string
	}{
		{"image", intPtr(1), nil, 0, 0, "text", false, []string{"image"}},
		{"audio", intPtr(4), nil, 0, 0, "text", false, []string{"audio"}},
		{"audio asset", intPtr(0), nil, 0, 0, "text", true, []string{"audio"}},
		{"file", intPtr(5), nil, 0, 0, "text", false, []string{"file"}},
		{"emoticon 9", intPtr(9), nil, 0, 0, "text", false, []string{"emoticon"}},
		{"emoticon 15", intPtr(15), nil, 0, 0, "text", false, []string{"emoticon"}},
		{"video", intPtr(10), nil, 0, 0, "text", false, []string{"video"}},
		{"link", intPtr(11), nil, 0, 0, "text", false, []string{"link"}},
		{"weibo_status", intPtr(14), nil, 0, 0, "text", false, []string{"weibo_status"}},
		{"system", nil, nil, 1, 0, "system_notice", false, []string{"system"}},
		{"recall", nil, intPtr(344), 0, 1, "text", false, []string{"recall"}},
		{"text", intPtr(0), nil, 0, 0, "text", false, []string{"text"}},
	}
	for _, tc := range cases {
		got := classifyMessageTypes(tc.mt, tc.type_, nil, tc.sys, tc.rec, tc.kind, "", nil, tc.audio)
		if !slices.Equal(got, tc.want) {
			t.Fatalf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestMatchWithMessageTypes(t *testing.T) {
	engine := newRegexEngine()
	defer engine.close()
	e := event{Account: "acc1", Group: "grp1", Source: "realtime"}

	// Message-type-only rule with empty content (e.g. red envelope without text).
	r := rule{MessageTypes: []string{"red_envelope"}, IngestSources: []string{"realtime"}}
	r.prepare()
	p := payload{Content: "", SenderUID: "100", MessageTypes: []string{"red_envelope"}}
	kws, types, ok := r.matchWithTypes(e, p, engine)
	if !ok || len(kws) != 0 || !slices.Equal(types, []string{"red_envelope"}) {
		t.Fatalf("expected red_envelope match, got ok=%v kws=%v types=%v", ok, kws, types)
	}

	// Non-matching message type must fail.
	p.MessageTypes = []string{"image"}
	if _, _, ok := r.matchWithTypes(e, p, engine); ok {
		t.Fatal("expected image not to match red_envelope rule")
	}

	// Combined message type + keyword requires both.
	r.Keywords = []string{"恭喜发财"}
	r.MatchType = "contains"
	r.prepare()
	p.MessageTypes = []string{"red_envelope"}
	p.Content = "普通文本"
	if _, _, ok := r.matchWithTypes(e, p, engine); ok {
		t.Fatal("expected combined rule to require keyword match too")
	}
	p.Content = "恭喜发财，大吉大利"
	kws, types, ok = r.matchWithTypes(e, p, engine)
	if !ok || !slices.Equal(kws, []string{"恭喜发财"}) || !slices.Equal(types, []string{"red_envelope"}) {
		t.Fatalf("expected combined match, got ok=%v kws=%v types=%v", ok, kws, types)
	}

	// Combined message type + sender requires both.
	r.Keywords = nil
	r.SourceSenderUids = []string{"100"}
	r.prepare()
	if _, types, ok := r.matchWithTypes(e, p, engine); !ok || !slices.Equal(types, []string{"red_envelope"}) {
		t.Fatalf("expected message type + sender match, got ok=%v types=%v", ok, types)
	}
	p.SenderUID = "200"
	if _, _, ok := r.matchWithTypes(e, p, engine); ok {
		t.Fatal("expected wrong sender to fail message type + sender rule")
	}
}
