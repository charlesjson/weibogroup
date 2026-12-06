package viewer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"sync/atomic"
	"testing"
)

func testCookiesForHost(host string) string {
	return string(jsonBytes([]object{{
		"name":   "SUB",
		"value":  "test-cookie",
		"domain": host,
		"path":   "/",
		"secure": false,
	}}))
}

func TestChatProviderResilientHandshake(t *testing.T) {
	var failHandshake atomic.Bool
	var capturedAnnotations map[string]any

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/webim/groupchat/send_message.json" {
			http.NotFound(w, r)
			return
		}
		if err := r.ParseForm(); err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal([]byte(r.Form.Get("annotations")), &capturedAnnotations); err != nil {
			t.Fatalf("invalid annotations JSON: %v", err)
		}
		w.Write(jsonBytes(object{"mid": "50001"}))
	}))
	defer apiSrv.Close()

	imSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if failHandshake.Load() {
			w.WriteHeader(500)
			return
		}
		w.Write([]byte(`[{"successful":true,"clientId":"cid-123"}]`))
	}))
	defer imSrv.Close()

	cookies := testCookiesForHost("127.0.0.1")
	p := &chatProvider{
		cookies:   cookies,
		client:    &http.Client{},
		apiBase:   apiSrv.URL,
		webIMBase: imSrv.URL,
	}

	// 1. Handshake succeeds -> includes clientid.
	ev, err := p.perform(context.Background(), "acc-1", "grp-1", "text", "hello", "", nil)
	if err != nil {
		t.Fatalf("perform with handshake failed: %v", err)
	}
	if ev["newestMessageId"] != "50001" || capturedAnnotations["clientid"] != "cid-123" {
		t.Fatalf("unexpected event/annotations with handshake: ev=%+v ann=%+v", ev, capturedAnnotations)
	}

	// 2. Handshake fails HTTP 500 -> omits clientid and still sends message.
	failHandshake.Store(true)
	capturedAnnotations = nil
	ev, err = p.perform(context.Background(), "acc-1", "grp-1", "text", "fallback", "", nil)
	if err != nil {
		t.Fatalf("perform should tolerate failed handshake, got %v", err)
	}
	if _, exists := capturedAnnotations["clientid"]; exists {
		t.Fatalf("expected clientid to be omitted on handshake failure, got %+v", capturedAnnotations)
	}
	if capturedAnnotations["webchat"] != float64(1) {
		t.Fatalf("expected webchat=1, got %+v", capturedAnnotations)
	}
}

func TestChatProviderGroupAttitude(t *testing.T) {
	var rejectAttitude atomic.Bool
	var lastForm map[string]string

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/webim/groupchat/attitude.json" {
			http.NotFound(w, r)
			return
		}
		if err := r.ParseForm(); err != nil {
			t.Fatal(err)
		}
		lastForm = map[string]string{
			"gid":      r.Form.Get("gid"),
			"mid":      r.Form.Get("mid"),
			"attitude": r.Form.Get("attitude"),
			"type":     r.Form.Get("type"),
			"source":   r.Form.Get("source"),
		}
		if rejectAttitude.Load() {
			w.Write(jsonBytes(object{"result": false}))
			return
		}
		w.Write(jsonBytes(object{"result": true}))
	}))
	defer apiSrv.Close()

	p := &chatProvider{
		cookies: testCookiesForHost("127.0.0.1"),
		client:  &http.Client{},
		apiBase: apiSrv.URL,
	}

	ev, err := p.performAttitude(context.Background(), "acc-1", "grp-1", "998877", "赞", 1)
	if err != nil {
		t.Fatalf("add attitude failed: %v", err)
	}
	if ev["source"] != "viewer-attitude" || lastForm["type"] != "1" || lastForm["attitude"] != "赞" || lastForm["mid"] != "998877" || lastForm["gid"] != "grp-1" {
		t.Fatalf("unexpected attitude result/form: ev=%+v form=%+v", ev, lastForm)
	}

	if _, err := p.performAttitude(context.Background(), "acc-1", "grp-1", "998877", "赞", 2); err != nil {
		t.Fatalf("cancel attitude failed: %v", err)
	}
	if lastForm["type"] != "2" {
		t.Fatalf("expected type=2 cancel, got %+v", lastForm)
	}

	rejectAttitude.Store(true)
	if _, err := p.performAttitude(context.Background(), "acc-1", "grp-1", "998877", "赞", 1); err == nil {
		t.Fatal("expected error when upstream attitude returns result=false")
	}
}

func TestChatProviderDirectMessageTextAndImage(t *testing.T) {
	var initExtprops map[string]any
	var lastNewForm map[string]string

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/webim/fileplatform/init.json":
			if err := r.ParseForm(); err != nil {
				t.Fatal(err)
			}
			if err := json.Unmarshal([]byte(r.Form.Get("extprops")), &initExtprops); err != nil {
				t.Fatal(err)
			}
			w.Write(jsonBytes(object{"fileToken": "tok-dm-1"}))
		case "/webim/uploadx.json":
			if err := r.ParseMultipartForm(1024 * 1024); err != nil {
				t.Fatal(err)
			}
			if r.FormValue("selectId") != "80001" {
				t.Errorf("expected selectId=80001, got %q", r.FormValue("selectId"))
			}
			w.Write(jsonBytes(object{"fid": "fid-dm-1"}))
		case "/webim/2/direct_messages/new.json":
			if err := r.ParseForm(); err != nil {
				t.Fatal(err)
			}
			lastNewForm = map[string]string{
				"uid":        r.Form.Get("uid"),
				"text":       r.Form.Get("text"),
				"fids":       r.Form.Get("fids"),
				"media_type": r.Form.Get("media_type"),
				"source":     r.Form.Get("source"),
			}
			w.Write(jsonBytes(object{"idstr": "777001"}))
		default:
			http.NotFound(w, r)
		}
	}))
	defer apiSrv.Close()

	p := &chatProvider{
		cookies: testCookiesForHost("127.0.0.1"),
		client:  &http.Client{},
		apiBase: apiSrv.URL,
	}

	// 1. Text DM.
	mid, fid, err := p.performDirectMessage(context.Background(), "80001", "私信测试", nil)
	if err != nil {
		t.Fatalf("text DM failed: %v", err)
	}
	if mid != "777001" || fid != "" || lastNewForm["uid"] != "80001" || lastNewForm["text"] != "私信测试" || lastNewForm["fids"] != "" {
		t.Fatalf("unexpected text DM payload: mid=%q fid=%q form=%+v", mid, fid, lastNewForm)
	}

	// 2. Image DM -> uploadType must be 1 (not 3).
	mid, fid, err = p.performDirectMessage(context.Background(), "80001", "", &chatUpload{data: []byte("pngbytes"), name: "a.png"})
	if err != nil {
		t.Fatalf("image DM failed: %v", err)
	}
	if mid != "777001" || fid != "fid-dm-1" || initExtprops["uploadType"] != float64(1) || initExtprops["recipientId"] != "80001" {
		t.Fatalf("unexpected DM upload init extprops: %+v", initExtprops)
	}
	if lastNewForm["fids"] != "fid-dm-1" || lastNewForm["media_type"] != "1" || lastNewForm["text"] != "分享图片" {
		t.Fatalf("unexpected image DM payload: %+v", lastNewForm)
	}
}

func TestChatProviderErrorClassification(t *testing.T) {
	var mode atomic.Int32
	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch mode.Load() {
		case 1:
			w.WriteHeader(200)
			w.Write(jsonBytes(object{"error": "Auth failed, Cookie expires or invalid.", "error_code": 21301}))
		default:
			w.WriteHeader(400)
			w.Write(jsonBytes(object{"error": "miss required parameter (text)", "error_code": 10016}))
		}
	}))
	defer apiSrv.Close()

	p := &chatProvider{
		cookies: testCookiesForHost("127.0.0.1"),
		client:  &http.Client{},
		apiBase: apiSrv.URL,
	}

	mode.Store(1)
	_, _, err := p.performDirectMessage(context.Background(), "80001", "hello", nil)
	var pe *providerError
	if !errors.As(err, &pe) || !pe.authExpired || pe.upstreamCode != 21301 {
		t.Fatalf("expected authExpired providerError for 21301, got %#v (err=%v)", pe, err)
	}

	mode.Store(2)
	_, _, err = p.performDirectMessage(context.Background(), "80001", "hello", nil)
	if !errors.As(err, &pe) || pe.authExpired || !pe.rejected || pe.upstreamCode != 10016 {
		t.Fatalf("expected rejected non-auth providerError for 10016, got %#v (err=%v)", pe, err)
	}
}

func TestExtractVideoCoverAndVideoPicFID(t *testing.T) {
	if _, err := exec.LookPath("ffmpeg"); err != nil {
		t.Skip("ffmpeg not installed in test environment")
	}
	tmpDir := t.TempDir()
	mp4Path := filepath.Join(tmpDir, "tiny.mp4")
	gen := exec.Command("ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=blue:s=64x64:d=0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", mp4Path)
	if out, err := gen.CombinedOutput(); err != nil {
		t.Skipf("ffmpeg could not synthesize sample mp4: %v (%s)", err, string(out))
	}
	videoBytes, err := os.ReadFile(mp4Path)
	if err != nil {
		t.Fatal(err)
	}

	cover, err := extractVideoCover(context.Background(), videoBytes, 0.5)
	if err != nil {
		t.Fatalf("extractVideoCover failed: %v", err)
	}
	if len(cover) < 2 || !bytes.HasPrefix(cover, []byte{0xFF, 0xD8}) {
		t.Fatalf("expected JPEG cover starting with FF D8, got %d bytes", len(cover))
	}

	var capturedAnnotations map[string]any
	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/webim/2/multimedia/init.json":
			w.Write(jsonBytes(object{"fileToken": "vtok", "auth": "vauth", "pieceSplitLength": 1048576}))
		case "/webim/fileplatform/init.json":
			w.Write(jsonBytes(object{"fileToken": "ctok"}))
		case "/webim/uploadx.json":
			w.Write(jsonBytes(object{"fid": "cover-fid-42"}))
		case "/webim/groupchat/send_message.json":
			_ = r.ParseForm()
			_ = json.Unmarshal([]byte(r.Form.Get("annotations")), &capturedAnnotations)
			w.Write(jsonBytes(object{"mid": "60001"}))
		default:
			http.NotFound(w, r)
		}
	}))
	defer apiSrv.Close()

	upSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Write(jsonBytes(object{"fid": "video-fid-99"}))
	}))
	defer upSrv.Close()

	p := &chatProvider{
		cookies:     testCookiesForHost("127.0.0.1"),
		client:      &http.Client{},
		apiBase:     apiSrv.URL,
		videoUpBase: upSrv.URL,
	}
	_, err = p.perform(context.Background(), "acc-1", "grp-1", "video", "", "", &chatUpload{
		data: videoBytes, name: "tiny.mp4", video: true, width: 64, height: 64, duration: 0.5,
	})
	if err != nil {
		t.Fatalf("video perform failed: %v", err)
	}
	if capturedAnnotations["video_pic_fid"] != "cover-fid-42" {
		t.Fatalf("expected video_pic_fid=cover-fid-42, got %+v", capturedAnnotations)
	}
}
