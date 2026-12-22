package msgtype

import (
	"encoding/json"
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

	// Sender-side red envelope placeholder ("发出红包消息，请在手机上查看") must classify as red_envelope.
	if !IsRedEnvelopeContent("发出红包消息，请在手机上查看") {
		t.Fatal("expected IsRedEnvelopeContent true for sender-side red envelope text")
	}
	senderRaw := map[string]any{
		"media_type": 13,
		"content":    "发出红包消息，请在手机上查看",
		"url_objects": []any{
			map[string]any{"url_ori": "http://t.cn/AXSend"},
		},
	}
	if got := Classify(intPtr(13), nil, nil, 0, 0, "user_message", "发出红包消息，请在手机上查看", senderRaw, false); !slices.Equal(got, []string{"red_envelope"}) {
		t.Fatalf("expected [red_envelope] for sender-side red envelope text, got %v", got)
	}
}

func TestRedEnvelopeFlagAndNestedImageURL(t *testing.T) {
	intPtr := func(v int) *int { return &v }
	genericCard := []any{
		map[string]any{
			"url_ori": "http://t.cn/AXQcsJr3",
			"object":  map[string]any{"object_type": "webpage"},
		},
	}

	// Top-level is_redenvelope / is_red_envelope truthy variants must classify media_type=13 card as red_envelope.
	for _, val := range []any{1, int64(1), float64(1), json.Number("1"), true, "1", " true "} {
		raw := map[string]any{
			"is_redenvelope": val,
			"url_objects":    genericCard,
		}
		if got := Classify(intPtr(13), nil, nil, 0, 0, "user_message", "w", raw, false); !slices.Equal(got, []string{"red_envelope"}) {
			t.Fatalf("expected [red_envelope] for is_redenvelope=%#v, got %v", val, got)
		}
	}
	if got := Classify(intPtr(13), nil, nil, 0, 0, "user_message", "w", map[string]any{
		"is_red_envelope": 1,
		"url_objects":     genericCard,
	}, false); !slices.Equal(got, []string{"red_envelope"}) {
		t.Fatalf("expected [red_envelope] for is_red_envelope=1, got %v", got)
	}

	// Negative flag values on a plain media_type=13 share card must stay link.
	for _, val := range []any{0, false, "0", "", nil} {
		raw := map[string]any{
			"is_redenvelope": val,
			"url_objects":    genericCard,
		}
		if got := Classify(intPtr(13), nil, nil, 0, 0, "user_message", "share", raw, false); !slices.Equal(got, []string{"link"}) {
			t.Fatalf("expected [link] for is_redenvelope=%#v, got %v", val, got)
		}
	}

	// Nested url_objects[0].object.object.image.url containing /red_envelope/ classifies as red_envelope.
	nestedImgRaw := map[string]any{
		"url_objects": []any{
			map[string]any{
				"object": map[string]any{
					"object_type": "webpage",
					"object": map[string]any{
						"object_type": "webpage",
						"image": map[string]any{
							"url": "https://img.t.sinajs.cn/t4/appstyle/red_envelope/images/mobile/new_red/card_icon140_new.png",
						},
					},
				},
			},
		},
	}
	if got := Classify(intPtr(13), nil, nil, 0, 0, "user_message", "w", nestedImgRaw, false); !slices.Equal(got, []string{"red_envelope"}) {
		t.Fatalf("expected [red_envelope] for nested image.url, got %v", got)
	}

	// Boundary: status.image.url must NOT trigger HasRedEnvelopePayload.
	statusImgRaw := map[string]any{
		"url_objects": []any{
			map[string]any{
				"status": map[string]any{
					"image": map[string]any{
						"url": "https://img.t.sinajs.cn/t4/appstyle/red_envelope/images/mobile/new_red/card_icon140_new.png",
					},
				},
			},
		},
	}
	if HasRedEnvelopePayload(statusImgRaw) {
		t.Fatal("expected url_objects[].status.image.url NOT to match HasRedEnvelopePayload")
	}

	// Realistic 5376833751358309-shaped JSON bytes via ClassifyFromRawBytes.
	realBytes := []byte(`{"id":"5376833751358309","type":321,"sub_type":101,"media_type":13,"content":"收到红包消息，请在手机上查看","is_redenvelope":1,"url_objects":[{"info":{"url_long":"https://weibo.com/p/2327026000216117624"},"object":{"object_type":"webpage","object":{"object_type":"webpage","summary":"@阿尼亚是安妮亞的红包","display_name":"w","image":{"url":"https://img.t.sinajs.cn/t4/appstyle/red_envelope/images/mobile/new_red/card_icon140_new.png"}}}}]}`)
	if got := ClassifyFromRawBytes(intPtr(13), intPtr(321), intPtr(101), 0, 0, "user_message", "", realBytes, false); !slices.Equal(got, []string{"red_envelope"}) {
		t.Fatalf("expected [red_envelope] for realistic payload, got %v", got)
	}
}
