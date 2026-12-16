package msgtype

import (
	"slices"
	"testing"
)

func TestClassifyAllCanonicalTypesAndBoundaries(t *testing.T) {
	intPtr := func(v int) *int { return &v }

	// Real Weibo red envelope (5373253423464534) with url_objects card_icon140_new.png & "的红包" description.
	realRedEnvelopeRaw := map[string]any{
		"media_type": 13,
		"content":    "收到红包消息，请在手机上查看",
		"url_objects": []any{
			map[string]any{
				"url_ori":     "http://t.cn/AXH9RXvz",
				"object_type": "webpage",
				"info": map[string]any{
					"url_long":    "https://weibo.com/p/2327026000215453318",
					"description": "@拾人牙慧的复读机的红包",
					"page_pic":    "https://img.t.sinajs.cn/t4/appstyle/red_envelope/images/mobile/new_red/card_icon140_new.png",
				},
			},
		},
	}
	if got := Classify(intPtr(13), nil, nil, 0, 0, "user_message", "收到红包消息，请在手机上查看", realRedEnvelopeRaw, false); !slices.Equal(got, []string{"red_envelope"}) {
		t.Fatalf("expected [red_envelope] for real Weibo red envelope, got %v", got)
	}

	// Same url_objects hint without placeholder content must still classify as red_envelope.
	if got := Classify(intPtr(13), nil, nil, 0, 0, "user_message", "恭喜发财", realRedEnvelopeRaw, false); !slices.Equal(got, []string{"red_envelope"}) {
		t.Fatalf("expected [red_envelope] from card hints, got %v", got)
	}

	// Plain media_type=13 linked share card must classify as link, NOT red_envelope.
	plainShareRaw := map[string]any{
		"url_objects": []any{
			map[string]any{
				"url_ori": "http://t.cn/AXXoty6s",
				"object":  map[string]any{"object_type": "collection"},
			},
		},
	}
	if got := Classify(intPtr(13), nil, nil, 0, 0, "user_message", "http://t.cn/AXXoty6s", plainShareRaw, false); !slices.Equal(got, []string{"link"}) {
		t.Fatalf("expected [link] for plain media_type=13 share, got %v", got)
	}

	// 3 nested object hops match red_envelope; 4th hop or status.object_type must NOT match red_envelope.
	hop3Raw := map[string]any{
		"url_objects": []any{
			map[string]any{"object": map[string]any{"object": map[string]any{"object": map[string]any{"object_type": "red_envelope"}}}},
		},
	}
	if !HasRedEnvelopePayload(hop3Raw) {
		t.Fatal("expected 3rd nested object hop to match HasRedEnvelopePayload")
	}
	hop4Raw := map[string]any{
		"url_objects": []any{
			map[string]any{"object": map[string]any{"object": map[string]any{"object": map[string]any{"object": map[string]any{"object_type": "red_envelope"}}}}},
		},
	}
	if HasRedEnvelopePayload(hop4Raw) {
		t.Fatal("expected 4th nested object hop NOT to match HasRedEnvelopePayload")
	}
	statusWrappedRaw := map[string]any{
		"url_objects": []any{
			map[string]any{"status": map[string]any{"object_type": "red_envelope"}},
		},
	}
	if HasRedEnvelopePayload(statusWrappedRaw) {
		t.Fatal("expected url_objects[].status.object_type NOT to match HasRedEnvelopePayload")
	}

	// Recalled image keeps both "image" and "recall".
	if got := Classify(intPtr(1), nil, nil, 0, 1, "user_message", "", nil, false); !slices.Equal(got, []string{"image", "recall"}) {
		t.Fatalf("expected [image recall], got %v", got)
	}

	// Audio asset enriches plain text into ["audio"].
	if got := Classify(intPtr(0), nil, nil, 0, 0, "user_message", "", nil, true); !slices.Equal(got, []string{"audio"}) {
		t.Fatalf("expected [audio], got %v", got)
	}

	// All remaining canonical types + plain text fallback.
	if got := Classify(intPtr(14), nil, nil, 0, 0, "user_message", "", nil, false); !slices.Equal(got, []string{"weibo_status"}) {
		t.Fatalf("expected [weibo_status], got %v", got)
	}
	if got := Classify(nil, nil, nil, 0, 0, "user_message", "hello", nil, false); !slices.Equal(got, []string{"text"}) || HasNonText(got) {
		t.Fatalf("expected [text] without non-text flag, got %v", got)
	}

	// ClassifyFromRawBytes reads content inside rawJSON when content parameter is empty.
	rawBytes := []byte(`{"content":"收到红包消息，请在手机上查看","url_objects":[{"url_ori":"http://t.cn/AX"}]}`)
	if got := ClassifyFromRawBytes(intPtr(13), nil, nil, 0, 0, "user_message", "", rawBytes, false); !slices.Equal(got, []string{"red_envelope"}) {
		t.Fatalf("expected ClassifyFromRawBytes to detect placeholder content red_envelope, got %v", got)
	}
}
