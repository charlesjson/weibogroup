package exporter

import (
	"archive/zip"
	"bytes"
	"context"
	"database/sql"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	_ "github.com/lib/pq"

	"weibogroup/internal/models"
	"weibogroup/internal/workerconfig"
)

func TestCSVEscapeCellAndParseKeywords(t *testing.T) {
	cases := []struct {
		in   string
		want string
	}{
		{"plain", "plain"},
		{"=1+2", "'=1+2"},
		{"+cmd", "'+cmd"},
		{"-neg", "'-neg"},
		{"@mention", "'@mention"},
		{"\tindented", "'\tindented"},
		{"a,b", `"a,b"`},
		{`say "hi"`, `"say ""hi"""`},
		{"multi\r\nline\rnext\nend", "multi line next end"},
	}
	for _, tc := range cases {
		if got := CSVEscapeCell(tc.in); got != tc.want {
			t.Errorf("CSVEscapeCell(%q) = %q, want %q", tc.in, got, tc.want)
		}
	}

	kws := ParseKeywords("one，two  three;four；five,five six seven eight nine ten eleven twelve")
	if len(kws) != 10 {
		t.Fatalf("ParseKeywords cap = %d, want 10 (%v)", len(kws), kws)
	}
	if kws[0] != "one" || kws[3] != "four" || kws[4] != "five" || kws[9] != "ten" {
		t.Fatalf("unexpected keyword cap result: %v", kws)
	}

	if got := EscapeLikePattern(`a_b%c\d`); got != `%a\_b\%c\\d%` {
		t.Fatalf("EscapeLikePattern = %q", got)
	}
}

func TestStreamingXLSXWideColumnsAndXML(t *testing.T) {
	var buf bytes.Buffer
	xw, err := NewStreamingXLSX(&buf, `Bad:Sheet/Name*?[1]`, []int{10, 20})
	if err != nil {
		t.Fatalf("NewStreamingXLSX failed: %v", err)
	}
	row := make([]string, 28)
	for i := range row {
		row[i] = "v"
	}
	row[26] = `AT&T <tag> "quote" ` + "\x01"
	if err := xw.WriteRow(row); err != nil {
		t.Fatalf("WriteRow failed: %v", err)
	}
	if err := xw.Close(); err != nil {
		t.Fatalf("Close failed: %v", err)
	}

	zr, err := zip.NewReader(bytes.NewReader(buf.Bytes()), int64(buf.Len()))
	if err != nil {
		t.Fatalf("zip.NewReader failed: %v", err)
	}
	files := map[string]string{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		data, _ := io.ReadAll(rc)
		rc.Close()
		files[f.Name] = string(data)
	}
	sheet := files["xl/worksheets/sheet1.xml"]
	if !strings.Contains(sheet, `r="AA1"`) {
		t.Fatalf("expected wide column AA1 in sheet1.xml: %s", sheet)
	}
	if !strings.Contains(sheet, `AT&amp;T &lt;tag&gt; &quot;quote&quot;`) {
		t.Fatalf("expected XML escaped cell content in sheet1.xml: %s", sheet)
	}
	if strings.ContainsRune(sheet, '\x01') {
		t.Fatal("sheet1.xml leaked illegal XML 1.0 control byte")
	}
}

func TestClassifyAssetCookiesAndUserMarkdownEnglish(t *testing.T) {
	str := func(s string) *string { return &s }

	if got := ClassifyAsset(models.MessageAsset{AssetType: "fid", AssetKey: "9", Title: str("voice.mp3")}); got.Kind != "audio" {
		t.Fatalf("fid mp3 kind = %q, want audio", got.Kind)
	}
	if got := ClassifyAsset(models.MessageAsset{AssetType: "file", AssetKey: "f1", URL: str("https://example.com/archive.zip")}); got.Kind != "file" {
		t.Fatalf("file kind = %q, want file", got.Kind)
	}
	if got := ClassifyAsset(models.MessageAsset{AssetType: "unknown", AssetKey: "u"}); got.Kind != "other" {
		t.Fatalf("unknown kind = %q, want other", got.Kind)
	}

	if !IsWeiboAssetHost("wx2.sinaimg.cn") || !IsWeiboAssetHost("video.weibocdn.com") || IsWeiboAssetHost("weibo.cn.evil.test") {
		t.Fatal("unexpected IsWeiboAssetHost result")
	}
	u, _ := url.Parse("https://upload.api.weibo.com/2/mss/msget")
	hdr := BuildCookieHeader([]StoredCookie{
		{Name: "SUB", Value: "v1", Domain: ".weibo.com", Expires: float64(time.Now().Add(time.Minute).Unix())},
		{Name: "OLD", Value: "v2", Domain: ".weibo.com", Expires: 1},
	}, u)
	if hdr != "SUB=v1" {
		t.Fatalf("BuildCookieHeader = %q, want SUB=v1", hdr)
	}

	ts := int64(1700000000)
	var md bytes.Buffer
	err := WriteUserMarkdownTo(
		&md,
		UserRequest{AccountID: "acct1", GroupID: "grp1", SenderUID: "u1", Locale: "en-US", From: "2023-11-01", To: "2023-11-30"},
		"Alice",
		"Acct",
		"Grp",
		[]UserExportMessage{
			{MessageID: "m1", MessageTime: &ts, IsRecalled: 1, Content: str("hello *md*")},
		},
		map[string][]ResolvedAsset{
			"m1": {
				{AssetType: "image", Status: "failed", Reason: "HTTP 403"},
				{AssetType: "audio", Status: "non-image", URL: "https://example.com/a.mp3"},
			},
		},
		map[string]string{},
		true,
		2,
		1,
		time.UTC,
	)
	if err != nil {
		t.Fatalf("WriteUserMarkdownTo failed: %v", err)
	}
	out := md.String()
	for _, want := range []string{
		"# Messages by Alice",
		"- Account: Acct",
		"- Date range: 2023-11-01 ~ 2023-11-30",
		"1 failed to download",
		"Result exceeded the row limit",
		"This message was recalled",
		"Image download failed",
		"HTTP 403",
		"[Audio](https://example.com/a.mp3)",
	} {
		if !strings.Contains(out, want) {
			t.Fatalf("expected %q in English markdown:\n%s", want, out)
		}
	}
}

func TestExportRequestValidationErrors(t *testing.T) {
	ctx := context.Background()
	if _, err := ExportMessages(ctx, nil, MessagesRequest{}); err == nil || !strings.Contains(err.Error(), "database") {
		t.Fatalf("expected db error, got %v", err)
	}
	if _, err := ExportUser(ctx, nil, UserRequest{}); err == nil || !strings.Contains(err.Error(), "database") {
		t.Fatalf("expected db error, got %v", err)
	}

	dsn := strings.TrimSpace(os.Getenv("WEIBO_CHAT_TEST_DATABASE_URL"))
	if dsn == "" {
		t.Skip("WEIBO_CHAT_TEST_DATABASE_URL is not set; skipping GORM validation & live PG export tests")
	}
	db, err := sql.Open("postgres", dsn)
	if err != nil {
		t.Fatal(err)
	}
	defer db.Close()
	gdb, err := workerconfig.OpenGorm(db)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ExportMessages(ctx, gdb, MessagesRequest{OwnerUserID: "o1", Format: "pdf", OutputPath: filepath.Join(t.TempDir(), "out.pdf")}); err == nil {
		t.Fatal("expected unsupported format error")
	}
	if _, err := ExportUser(ctx, gdb, UserRequest{OwnerUserID: "missing-owner", AccountID: "missing-acc", GroupID: "missing-grp", SenderUID: "missing-u", OutputPath: filepath.Join(t.TempDir(), "u.zip")}); err == nil {
		t.Fatal("expected account not found error")
	}
}

func TestPlanUserExportAssetsSkipsDuplicateImagesWithoutFailedPlaceholder(t *testing.T) {
	str := func(s string) *string { return &s }
	msgs := []UserExportMessage{{MessageID: "m1", Content: str("hello")}}
	assets := map[string][]models.MessageAsset{
		"m1": {
			{AssetType: "image", AssetKey: "img1", URL: str("https://wx1.sinaimg.cn/large/a.jpg")},
			{AssetType: "image", AssetKey: "img1", URL: str("https://wx1.sinaimg.cn/large/a.jpg")},
			{AssetType: "video", AssetKey: "vid1", URL: str("https://video.weibocdn.com/v.mp4")},
		},
	}
	resolved, tasks := planUserExportAssets(msgs, assets)
	if len(tasks) != 1 || tasks[0].assetIdx != 0 {
		t.Fatalf("expected 1 image task at assetIdx 0, got %+v", tasks)
	}
	if len(resolved["m1"]) != 2 {
		t.Fatalf("expected duplicate image omitted from resolvedByMsg, got %+v", resolved["m1"])
	}
	resolved["m1"][0].Status = "ok"
	resolved["m1"][0].ZipPath = "assets/m1-1.jpg"

	var md bytes.Buffer
	if err := WriteUserMarkdownTo(&md, UserRequest{SenderUID: "u1", Locale: "en-US"}, "Alice", "Acct", "Grp", msgs, resolved, nil, false, 1, 0, time.UTC); err != nil {
		t.Fatalf("WriteUserMarkdownTo: %v", err)
	}
	if strings.Contains(md.String(), "Image download failed") {
		t.Fatalf("duplicate image leaked failed placeholder into markdown:\n%s", md.String())
	}
}

func TestPlanUserExportAssetsCrossMessageDedup(t *testing.T) {
	str := func(s string) *string { return &s }
	msgs := []UserExportMessage{
		{MessageID: "m1", Content: str("first")},
		{MessageID: "m2", Content: str("second")},
	}
	assets := map[string][]models.MessageAsset{
		"m1": {
			{AssetType: "image", AssetKey: "img1", URL: str("https://wx1.sinaimg.cn/large/shared.jpg?t=1")},
		},
		"m2": {
			{AssetType: "image", AssetKey: "img2", URL: str("https://wx1.sinaimg.cn/large/shared.jpg?t=2")},
		},
	}
	resolved, tasks := planUserExportAssets(msgs, assets)
	if len(tasks) != 1 {
		t.Fatalf("expected cross-message dedup to produce 1 unique fetch task, got %d (%+v)", len(tasks), tasks)
	}
	if len(tasks[0].extraTargets) != 1 || tasks[0].extraTargets[0].msgID != "m2" || tasks[0].extraTargets[0].assetIdx != 0 {
		t.Fatalf("unexpected extraTargets: %+v", tasks[0].extraTargets)
	}
	if len(resolved["m1"]) != 1 || len(resolved["m2"]) != 1 {
		t.Fatalf("expected both messages to retain resolved asset placeholders: %+v", resolved)
	}
}

func TestKeywordLikeConditionAndXLSXSanitization(t *testing.T) {
	cond2, args2 := keywordLikeCondition("你好")
	if !strings.Contains(cond2, "weibogroup_text_bigrams(m.content) @> ARRAY[?]::text[]") || len(args2) != 2 || args2[0] != "你好" {
		t.Fatalf("expected bigram condition for 2-char CJK keyword, got cond=%q args=%v", cond2, args2)
	}
	cond3, args3 := keywordLikeCondition("hello")
	if strings.Contains(cond3, "weibogroup_text_bigrams") || len(args3) != 1 {
		t.Fatalf("expected plain LIKE for 5-char keyword, got cond=%q args=%v", cond3, args3)
	}

	if got := sanitizeSheetName(`Bad:Sheet/Name*?[1]`); strings.ContainsAny(got, `:/\*?[]`) {
		t.Fatalf("sanitizeSheetName leaked illegal Excel chars: %q", got)
	}
	longName := strings.Repeat("中", 40)
	if got := sanitizeSheetName(longName); len([]rune(got)) != 31 {
		t.Fatalf("sanitizeSheetName rune length = %d, want 31", len([]rune(got)))
	}
}

func TestLimitedCountingWriterAndEstimateValidation(t *testing.T) {
	var buf bytes.Buffer
	cw := &limitedCountingWriter{w: &buf, maxBytes: 10}
	if n, err := cw.Write([]byte("12345")); err != nil || n != 5 || cw.Bytes() != 5 {
		t.Fatalf("first write failed: n=%d err=%v bytes=%d", n, err, cw.Bytes())
	}
	if _, err := cw.Write([]byte("678901")); err != ErrExportTooLarge {
		t.Fatalf("expected ErrExportTooLarge, got %v", err)
	}

	var emitted []Progress
	pt := newProgressThrottle(func(p Progress) { emitted = append(emitted, p) })
	pt.emit(Progress{Stage: "formatting", Processed: 1}, false)
	pt.emit(Progress{Stage: "formatting", Processed: 2}, false) // throttled
	pt.emit(Progress{Stage: "finalizing", Processed: 2}, true)  // forced stage change
	if len(emitted) != 2 || emitted[0].Stage != "formatting" || emitted[1].Stage != "finalizing" {
		t.Fatalf("unexpected throttled progress events: %+v", emitted)
	}

	if _, err := EstimateMessages(context.Background(), nil, EstimateRequest{}); err == nil {
		t.Fatal("expected EstimateMessages nil db error")
	}
	if _, err := EstimateUser(context.Background(), nil, EstimateRequest{}); err == nil {
		t.Fatal("expected EstimateUser nil db error")
	}
}

func TestProgressThrottleConcurrentRace(t *testing.T) {
	var count atomic.Int32
	pt := newProgressThrottle(func(p Progress) {
		count.Add(1)
	})
	var wg sync.WaitGroup
	for g := 0; g < 8; g++ {
		wg.Add(1)
		go func(id int) {
			defer wg.Done()
			for i := 0; i < 50; i++ {
				pt.emit(Progress{Stage: "fetching_assets", Processed: i, AssetsDone: id}, i == 0)
			}
		}(g)
	}
	wg.Wait()
	if count.Load() < 8 {
		t.Fatalf("expected at least 8 forced emits, got %d", count.Load())
	}
}
