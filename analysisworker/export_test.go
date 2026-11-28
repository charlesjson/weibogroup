package main

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"

	"weibogroup/internal/models"
)

func TestStreamingXLSXValidArchiveAndEscaping(t *testing.T) {
	var buf bytes.Buffer
	xw, err := newStreamingXLSX(&buf, "消息", []int{12, 20, 16, 16, 14, 60})
	if err != nil {
		t.Fatalf("newStreamingXLSX failed: %v", err)
	}
	if err := xw.WriteRow([]string{"消息ID", "时间", "发送者UID", "发送者昵称", "消息类型", "内容"}); err != nil {
		t.Fatal(err)
	}
	// Include XML special chars and illegal control byte \x00 / \x07
	if err := xw.WriteRow([]string{"1001", "2026-01-01 12:00:00", "u1", "A&B <vip>", "text", "hello \"world\" \x00\x07\nline2"}); err != nil {
		t.Fatal(err)
	}
	if err := xw.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}

	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("output is not a valid zip: %v", err)
	}
	entries := map[string]string{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, _ := io.ReadAll(rc)
		rc.Close()
		entries[f.Name] = string(data)
	}
	for _, required := range []string{"[Content_Types].xml", "_rels/.rels", "xl/workbook.xml", "xl/_rels/workbook.xml.rels", "xl/styles.xml", "xl/worksheets/sheet1.xml"} {
		if _, ok := entries[required]; !ok {
			t.Fatalf("missing required OOXML entry %s", required)
		}
	}
	sheet := entries["xl/worksheets/sheet1.xml"]
	if !strings.Contains(sheet, "A&amp;B &lt;vip&gt;") {
		t.Fatalf("expected XML-escaped sender name in sheet1.xml: %s", sheet)
	}
	if strings.ContainsAny(sheet, "\x00\x07") {
		t.Fatalf("sheet1.xml must not contain illegal XML 1.0 control characters")
	}
	if !strings.Contains(entries["xl/workbook.xml"], `name="消息"`) {
		t.Fatalf("expected localized sheet name in workbook.xml: %s", entries["xl/workbook.xml"])
	}
}

func TestCSVFormulaNeutralizationAndKeywords(t *testing.T) {
	cases := map[string]string{
		"=SUM(A1:A2)":      "'=SUM(A1:A2)",
		"+cmd":             "'+cmd",
		"-1+1":             "'-1+1",
		"@evil":            "'@evil",
		"hello, \"world\"": `"hello, ""world"""`,
		"line1\r\nline2":   "line1 line2",
	}
	for in, want := range cases {
		if got := csvEscapeCell(in); got != want {
			t.Errorf("csvEscapeCell(%q) = %q, want %q", in, got, want)
		}
	}

	kws := parseExportKeywords("红包，抢购 红包  alpha,beta")
	if len(kws) != 4 || kws[0] != "红包" || kws[1] != "抢购" || kws[2] != "alpha" || kws[3] != "beta" {
		t.Fatalf("unexpected parsed keywords: %#v", kws)
	}

	if got := escapeLikePattern(`100%_a\b`); got != `%100\%\_a\\b%` {
		t.Fatalf("unexpected escaped LIKE pattern: %q", got)
	}
}

func TestWeiboAssetHostAndCookies(t *testing.T) {
	if !isWeiboAssetHost("wx1.sinaimg.cn") || !isWeiboAssetHost("upload.api.weibo.com") {
		t.Fatal("expected sinaimg and upload.api.weibo.com to be allowed")
	}
	if isWeiboAssetHost("evil.example.com") {
		t.Fatal("expected evil.example.com to be rejected")
	}
	u, _ := url.Parse("https://upload.api.weibo.com/2/mss/msget?fid=1")
	cookies := []storedCookie{
		{Name: "SUB", Value: "abc", Domain: ".weibo.com", Expires: float64(time.Now().Add(time.Hour).Unix())},
		{Name: "EXPIRED", Value: "old", Domain: ".weibo.com", Expires: 100},
		{Name: "OTHER", Value: "x", Domain: ".other.com"},
	}
	if hdr := buildCookieHeader(cookies, u); hdr != "SUB=abc" {
		t.Fatalf("unexpected cookie header: %q", hdr)
	}
}

func TestControlHTTPServerHealthAndSemanticStatus(t *testing.T) {
	w := &worker{
		semantic: &semanticIndexer{
			cfg: semanticConfig{Enabled: true, APIKey: "k", Model: "text-embedding-3-small", Dimensions: 1536},
		},
	}
	srv := w.newControlHTTPServer()

	req := httptest.NewRequest(http.MethodGet, "/semantic/status", nil)
	rec := httptest.NewRecorder()
	srv.Handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	var st semanticStatus
	if err := json.NewDecoder(rec.Body).Decode(&st); err != nil {
		t.Fatal(err)
	}
	if !st.Enabled || !st.Configured || st.Model != "text-embedding-3-small" || st.Dimensions != 1536 {
		t.Fatalf("unexpected status: %+v", st)
	}
}

func TestClassifyAssetAndNestedQuoteMarkdown(t *testing.T) {
	strPtr := func(s string) *string { return &s }

	cases := []struct {
		asset    models.MessageAsset
		wantKind string
		wantSub  string
	}{
		{models.MessageAsset{AssetType: "image", AssetKey: "k1", URL: strPtr("https://wx1.sinaimg.cn/a.jpg")}, "image", "sinaimg.cn"},
		{models.MessageAsset{AssetType: "fid", AssetKey: "12345", Title: strPtr("photo.png")}, "image", "fid=12345"},
		{models.MessageAsset{AssetType: "fid", AssetKey: "12346", Title: strPtr(weiboAudioFIDMarker)}, "audio", ""},
		{models.MessageAsset{AssetType: "fid", AssetKey: "12347", Title: strPtr("clip.mp4")}, "video", ""},
		{models.MessageAsset{AssetType: "fid", AssetKey: "12348", Title: strPtr("doc.pdf")}, "file", ""},
		{models.MessageAsset{AssetType: "video", AssetKey: "v1", URL: strPtr("https://video.weibocdn.com/a.mp4")}, "video", "a.mp4"},
		{models.MessageAsset{AssetType: "audio", AssetKey: "a1", URL: strPtr("https://example.com/a.mp3")}, "audio", "a.mp3"},
	}
	for _, tc := range cases {
		got := classifyAsset(tc.asset)
		if got.kind != tc.wantKind {
			t.Errorf("classifyAsset(%+v).kind = %q, want %q", tc.asset, got.kind, tc.wantKind)
		}
		if tc.wantSub != "" && !strings.Contains(got.fetchURL, tc.wantSub) {
			t.Errorf("classifyAsset(%+v).fetchURL = %q, want substring %q", tc.asset, got.fetchURL, tc.wantSub)
		}
	}

	ts := int64(1700000000)
	quoteBytes, _ := json.Marshal(map[string]any{
		"sender":    "Alice",
		"messageId": "m-parent",
		"text":      "reply body",
		"nested": map[string]any{
			"sender":    "Bob",
			"messageId": "m-root",
			"text":      "root *text*",
			"nested": map[string]any{
				"text": "deep text",
			},
		},
	})
	msgs := []userExportMessage{
		{
			MessageID:   "m-child",
			MessageTime: &ts,
			Content:     strPtr("ignored legacy"),
			Quote:       quoteBytes,
		},
	}
	resolved := map[string][]resolvedAsset{
		"m-child": {
			{assetType: "image", assetKey: "k1", zipPath: "assets/m-child-1.jpg", status: "ok"},
		},
	}
	var md bytes.Buffer
	err := writeUserMarkdownTo(
		&md,
		exportUserRequest{AccountID: "acct1", GroupID: "grp1", SenderUID: "u1", Locale: "zh-CN"},
		"Tester",
		"MainAcct",
		"GroupName",
		msgs,
		resolved,
		map[string]string{},
		false,
		1,
		0,
		time.UTC,
	)
	if err != nil {
		t.Fatalf("writeUserMarkdownTo failed: %v", err)
	}
	out := md.String()
	for _, want := range []string{
		"# Tester 的发言记录",
		"- 账号: MainAcct",
		"- 群组: GroupName",
		"## 2023-11-14",
		"#### 2023-11-14 22:13:20 · `m-child`",
		"> @Alice：root \\*text\\*",
		">> @Bob：deep text",
		"```\nreply body\n```",
		"![图片 m-child-1](assets/m-child-1.jpg)",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("expected %q in rendered markdown:\n%s", want, out)
		}
	}
}
