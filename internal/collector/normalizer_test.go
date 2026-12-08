package collector

import (
	"testing"
)

func TestCompareMIDAndIncrement(t *testing.T) {
	if CompareMID("9", "10") >= 0 {
		t.Fatal("expected 9 < 10 numerically")
	}
	if CompareMID("5000000000000000009", "5000000000000000010") >= 0 {
		t.Fatal("expected 64-bit precision comparison")
	}
	if IncrementMID("99") != "100" || IncrementMID("5000000000000000009") != "5000000000000000010" {
		t.Fatal("unexpected IncrementMID result")
	}
}

func TestParseQuoteContentNested(t *testing.T) {
	msg := "「@alice:「@bob:origin」\n- - - - - - - - - - - - - - -\naliceReply」\n- - - - - - - - - - - - - - -\nfinalReply"
	q := ParseQuoteContent(msg)
	if q == nil || q.Sender == nil || *q.Sender != "alice" || q.Text != "finalReply" {
		t.Fatalf("unexpected outer quote: %+v", q)
	}
	if q.Nested == nil || q.Nested.Sender == nil || *q.Nested.Sender != "bob" || q.Nested.Text != "aliceReply" {
		t.Fatalf("unexpected middle quote: %+v", q.Nested)
	}
	if q.Nested.Nested == nil || q.Nested.Nested.Text != "origin" {
		t.Fatalf("unexpected inner quote: %+v", q.Nested.Nested)
	}
}

func TestClassifyMessageSystemVsRealSender322(t *testing.T) {
	t322 := 322
	t331 := 331
	// Real sender using client type 322 without lifecycle template stays user_message.
	isSys, kind := ClassifyMessage("12345", "Alice", &t322, nil, "hello world", map[string]any{
		"type":      322,
		"from_uid":  "12345",
		"from_user": map[string]any{"id": 12345, "screen_name": "Alice"},
	})
	if isSys || kind != "user_message" {
		t.Fatalf("expected user_message for non-lifecycle 322, got isSys=%v kind=%s", isSys, kind)
	}

	// Fans-group bot notice is always system_notice.
	isSys, kind = ClassifyMessage("5394206608", "粉丝群", &t322, nil, "成员加入了群聊", map[string]any{
		"type":      322,
		"from_uid":  "5394206608",
		"from_user": map[string]any{"id": 5394206608, "screen_name": "粉丝群"},
	})
	if !isSys || kind != "system_notice" {
		t.Fatalf("expected system_notice for fans bot, got isSys=%v kind=%s", isSys, kind)
	}

	// Recall 331 is system_notice.
	isSys, kind = ClassifyMessage("12345", "Alice", &t331, nil, "", map[string]any{"type": 331, "ids": []any{"9001"}})
	if !isSys || kind != "system_notice" {
		t.Fatalf("expected system_notice for 331 recall, got isSys=%v kind=%s", isSys, kind)
	}
}

func TestNormalizeMessageAssetsAndHasMedia(t *testing.T) {
	raw := map[string]any{
		"id":         "5000000000000000123",
		"gid":        "7001",
		"time":       1796440000,
		"type":       321,
		"media_type": 1,
		"content":    "check https://example.com/a [/smile.png]",
		"fids":       []any{"998877"},
		"from_uid":   "123",
		"from_user": map[string]any{
			"id":                123,
			"screen_name":       "Bob",
			"profile_image_url": "https://tvax1.sinaimg.cn/avatar.jpg",
		},
	}
	if !HasPublicationMedia(raw) {
		t.Fatal("expected HasPublicationMedia true for fid image")
	}
	norm, err := NormalizeMessage("acc1", "7001", raw)
	if err != nil {
		t.Fatalf("NormalizeMessage error: %v", err)
	}
	if norm.Message.MessageID != "5000000000000000123" || norm.User == nil || norm.User.UID != "123" {
		t.Fatalf("unexpected normalized message/user: %+v", norm)
	}
	if len(norm.FIDs) != 1 || norm.FIDs[0] != "998877" {
		t.Fatalf("unexpected fids: %v", norm.FIDs)
	}
	if emojis := ExtractEmojiFilenames(*norm.Message.Content); len(emojis) != 1 || emojis[0] != "smile.png" {
		t.Fatalf("unexpected emojis: %v", emojis)
	}
	delete(raw, "fids")
	if HasPublicationMedia(raw) {
		t.Fatal("expected HasPublicationMedia false without fids/pics")
	}
}

func TestCanonicalMediaTypeAssetExtraction(t *testing.T) {
	t.Run("video media_type 10 produces only fid without false red_envelope", func(t *testing.T) {
		raw := map[string]any{
			"id":         "5373215708028821",
			"gid":        "4761715839862414",
			"media_type": 10,
			"content":    "分享视频",
			"fids":       []any{float64(5373215709071951)},
		}
		assets := ExtractAssets("4761715839862414", "5373215708028821", raw, true)
		if len(assets) != 1 || assets[0].AssetType != "fid" || assets[0].AssetKey != "5373215709071951" {
			t.Fatalf("expected only fid asset for video, got %+v", assets)
		}
	})

	t.Run("file media_type 5 produces only fid without false location", func(t *testing.T) {
		raw := map[string]any{
			"id":         "5372964258185679",
			"gid":        "4761715839862414",
			"media_type": 5,
			"content":    "report.pdf",
			"fids":       []any{float64(5372964253993244)},
		}
		assets := ExtractAssets("4761715839862414", "5372964258185679", raw, true)
		if len(assets) != 1 || assets[0].AssetType != "fid" {
			t.Fatalf("expected only fid asset for file, got %+v", assets)
		}
	})

	t.Run("audio media_type 4 marks fid with AudioFIDMarker", func(t *testing.T) {
		raw := map[string]any{
			"id":         "5372964258185680",
			"gid":        "4761715839862414",
			"media_type": 4,
			"content":    "语音",
			"fids":       []any{"998801"},
		}
		assets := ExtractAssets("4761715839862414", "5372964258185680", raw, true)
		if len(assets) != 1 || assets[0].AssetType != "fid" || assets[0].Title != AudioFIDMarker {
			t.Fatalf("expected audio marker on fid, got %+v", assets)
		}
	})

	t.Run("genuine red_envelope media_type 13 without url_objects emits placeholder", func(t *testing.T) {
		raw := map[string]any{
			"id":         "5222759644005904",
			"gid":        "4761715839862414",
			"media_type": 13,
			"content":    "收到红包消息，请在手机上查看",
		}
		assets := ExtractAssets("4761715839862414", "5222759644005904", raw, true)
		if len(assets) != 1 || assets[0].AssetType != "red_envelope" {
			t.Fatalf("expected red_envelope asset, got %+v", assets)
		}
	})

	t.Run("media_type 13 with url_objects linked share never emits red_envelope", func(t *testing.T) {
		raw := map[string]any{
			"id":         "5223112226639643",
			"gid":        "4761715839862414",
			"media_type": 13,
			"content":    "http://t.cn/AXwLVOuz",
			"url_objects": []any{
				map[string]any{
					"url_ori": "http://t.cn/AXwLVOuz",
					"info":    map[string]any{"url_long": "https://weibo.com/1/2"},
				},
			},
		}
		assets := ExtractAssets("4761715839862414", "5223112226639643", raw, true)
		for _, a := range assets {
			if a.AssetType == "red_envelope" {
				t.Fatalf("unexpected false red_envelope asset: %+v", assets)
			}
		}
	})
}

func TestClassifyMessageFansGroupTemplateNotice(t *testing.T) {
	t321 := 321
	sub101 := 101

	// Templated 粉丝群 badge/lucky notices (type 321, sub_type 101) must be system_notice.
	isSys, kind := ClassifyMessage("5394206608", "粉丝群", &t321, &sub101, "恭喜还没想好叫什么已...今日蝉联“夜猫”标识", map[string]any{
		"type":      321,
		"sub_type":  101,
		"from_uid":  "5394206608",
		"template":  "恭喜{{nick.DATA}}今日蝉联“{{title.DATA}}”标识",
		"from_user": map[string]any{"id": 5394206608, "screen_name": "粉丝群", "profile_url": "fansgroups"},
	})
	if !isSys || kind != "system_notice" {
		t.Fatalf("expected system_notice for 粉丝群 badge template, got isSys=%v kind=%s", isSys, kind)
	}

	isSys, kind = ClassifyMessage("5394206608", "粉丝群", &t321, &sub101, "@0x指纹 是本轮最佳手气", map[string]any{
		"type":      321,
		"sub_type":  101,
		"from_uid":  "5394206608",
		"template":  "{{nick.DATA}} 是本轮最佳手气",
		"from_user": map[string]any{"id": 5394206608, "screen_name": "粉丝群", "profile_url": "fansgroups"},
	})
	if !isSys || kind != "system_notice" {
		t.Fatalf("expected system_notice for 粉丝群 best-luck template, got isSys=%v kind=%s", isSys, kind)
	}

	// Regular user type 321 message stays user_message.
	isSys, kind = ClassifyMessage("12345", "Alice", &t321, &sub101, "正常群聊内容", map[string]any{
		"type":      321,
		"sub_type":  101,
		"from_uid":  "12345",
		"from_user": map[string]any{"id": 12345, "screen_name": "Alice"},
	})
	if isSys || kind != "user_message" {
		t.Fatalf("expected user_message for regular 321 message, got isSys=%v kind=%s", isSys, kind)
	}
}
