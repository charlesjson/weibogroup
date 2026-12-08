package viewer

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"mime/multipart"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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

func TestChatProviderGroupAndDirectMessageFileSend(t *testing.T) {
	var initTypes []string
	var initExtprops []map[string]any
	var uploadedChunks []map[string]string
	var lastGroupSend map[string]string
	var lastDMSend map[string]string

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/webim/fileplatform/init.json":
			if err := r.ParseForm(); err != nil {
				t.Fatal(err)
			}
			initTypes = append(initTypes, r.Form.Get("type"))
			var ext map[string]any
			if err := json.Unmarshal([]byte(r.Form.Get("extprops")), &ext); err != nil {
				t.Fatal(err)
			}
			initExtprops = append(initExtprops, ext)
			w.Write(jsonBytes(object{"fileToken": "tok-file-1", "length": 1}))
		case "/webim/uploadx.json":
			if err := r.ParseMultipartForm(4 * 1024 * 1024); err != nil {
				t.Fatal(err)
			}
			f, _, err := r.FormFile("file")
			if err != nil {
				t.Fatal(err)
			}
			b, _ := io.ReadAll(f)
			f.Close()
			uploadedChunks = append(uploadedChunks, map[string]string{
				"chunk":    r.FormValue("chunk"),
				"chunks":   r.FormValue("chunks"),
				"startloc": r.FormValue("startloc"),
				"selectId": r.FormValue("selectId"),
				"bytes":    string(rune('0' + len(b))),
			})
			if r.FormValue("chunk") == "1" || r.FormValue("chunks") == "1" {
				w.Write(jsonBytes(object{"fid": "fid-file-99"}))
			} else {
				w.Write(jsonBytes(object{"uploaded": true}))
			}
		case "/webim/groupchat/send_message.json":
			if err := r.ParseForm(); err != nil {
				t.Fatal(err)
			}
			lastGroupSend = map[string]string{
				"id":         r.Form.Get("id"),
				"content":    r.Form.Get("content"),
				"fids":       r.Form.Get("fids"),
				"media_type": r.Form.Get("media_type"),
			}
			w.Write(jsonBytes(object{"mid": "70001"}))
		case "/webim/2/direct_messages/new.json":
			if err := r.ParseForm(); err != nil {
				t.Fatal(err)
			}
			lastDMSend = map[string]string{
				"uid":        r.Form.Get("uid"),
				"text":       r.Form.Get("text"),
				"fids":       r.Form.Get("fids"),
				"media_type": r.Form.Get("media_type"),
			}
			w.Write(jsonBytes(object{"idstr": "80001"}))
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

	// 1. Group file send across 2 chunks (1500 bytes with init.length=1 KB).
	payload := bytes.Repeat([]byte("A"), 1500)
	ev, err := p.perform(context.Background(), "acc-1", "grp-1", "file", "", "", &chatUpload{
		data: payload,
		name: "报告.pdf",
		file: true,
	})
	if err != nil {
		t.Fatalf("group file perform failed: %v", err)
	}
	if ev["newestMessageId"] != "70001" {
		t.Fatalf("unexpected event: %+v", ev)
	}
	if len(initTypes) != 1 || initTypes[0] != "dm_attachment_default" {
		t.Fatalf("expected dm_attachment_default, got %+v", initTypes)
	}
	if initExtprops[0]["uploadType"] != float64(3) || initExtprops[0]["recipientId"] != "grp-1" {
		t.Fatalf("unexpected group extprops: %+v", initExtprops[0])
	}
	if len(uploadedChunks) != 2 ||
		uploadedChunks[0]["chunk"] != "0" || uploadedChunks[0]["chunks"] != "2" || uploadedChunks[0]["startloc"] != "0" ||
		uploadedChunks[1]["chunk"] != "1" || uploadedChunks[1]["chunks"] != "2" || uploadedChunks[1]["startloc"] != "1024" {
		t.Fatalf("unexpected chunk sequence: %+v", uploadedChunks)
	}
	if lastGroupSend["media_type"] != "5" || lastGroupSend["content"] != "报告.pdf" || lastGroupSend["fids"] != "fid-file-99" {
		t.Fatalf("unexpected group send form: %+v", lastGroupSend)
	}

	// 2. DM file send -> uploadType=1, media_type=5, text=filename.
	uploadedChunks = nil
	mid, fid, err := p.performDirectMessage(context.Background(), "90001", "", &chatUpload{
		data: []byte("hello"),
		name: "notes.txt",
		file: true,
	})
	if err != nil {
		t.Fatalf("dm file perform failed: %v", err)
	}
	if mid != "80001" || fid != "fid-file-99" {
		t.Fatalf("unexpected dm result: mid=%q fid=%q", mid, fid)
	}
	if len(initTypes) != 2 || initTypes[1] != "dm_attachment_default" {
		t.Fatalf("expected dm_attachment_default for DM, got %+v", initTypes)
	}
	if initExtprops[1]["uploadType"] != float64(1) || initExtprops[1]["recipientId"] != "90001" {
		t.Fatalf("unexpected DM extprops: %+v", initExtprops[1])
	}
	if lastDMSend["media_type"] != "5" || lastDMSend["text"] != "notes.txt" || lastDMSend["fids"] != "fid-file-99" {
		t.Fatalf("unexpected DM send form: %+v", lastDMSend)
	}
}

func makeMultipartFileRequest(t *testing.T, fields map[string]string, fileField, fileName string, data []byte) *request {
	t.Helper()
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	for k, v := range fields {
		if err := w.WriteField(k, v); err != nil {
			t.Fatal(err)
		}
	}
	if fileField != "" {
		part, err := w.CreateFormFile(fileField, fileName)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := part.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	w.Close()
	r := httptest.NewRequest("POST", "/api/ui/accounts/a/groups/g/messages/file", &buf)
	r.Header.Set("Content-Type", w.FormDataContentType())
	return &request{Request: r, w: httptest.NewRecorder()}
}

func TestReadChatFileValidation(t *testing.T) {
	// 1. Empty file -> 400 EMPTY_FILE.
	reqEmpty := makeMultipartFileRequest(t, nil, "file", "empty.txt", nil)
	if _, _, err := readChatFile(reqEmpty, false); err == nil {
		t.Fatal("expected error for empty file")
	} else {
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 400 || ae.code != "EMPTY_FILE" {
			t.Fatalf("expected 400 EMPTY_FILE, got %+v", err)
		}
	}

	// 2. Missing file part -> 400 NO_FILE.
	reqMissing := makeMultipartFileRequest(t, map[string]string{"fileName": "x.txt"}, "", "", nil)
	if _, _, err := readChatFile(reqMissing, false); err == nil {
		t.Fatal("expected error for missing file")
	} else {
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 400 || ae.code != "NO_FILE" {
			t.Fatalf("expected 400 NO_FILE, got %+v", err)
		}
	}

	// 3. Invalid UID for DM -> 400.
	reqBadUID := makeMultipartFileRequest(t, map[string]string{"uid": "abc"}, "file", "a.txt", []byte("hi"))
	if _, _, err := readChatFile(reqBadUID, true); err == nil {
		t.Fatal("expected error for non-numeric uid")
	} else {
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 400 {
			t.Fatalf("expected 400 for invalid uid, got %+v", err)
		}
	}

	// 4. Valid multipart with Unicode fileName field overriding sanitized part name.
	reqValid := makeMultipartFileRequest(
		t,
		map[string]string{"uid": "123456", "fileName": "../../会议纪要.docx"},
		"file",
		"fallback.docx",
		[]byte("doc-bytes"),
	)
	up, uid, err := readChatFile(reqValid, true)
	if err != nil {
		t.Fatalf("expected valid upload, got %v", err)
	}
	if uid != "123456" || up.name != "会议纪要.docx" || !up.file || !strings.EqualFold(string(up.data), "doc-bytes") {
		t.Fatalf("unexpected parsed file upload: up=%+v uid=%q", up, uid)
	}
}

func TestChatProviderDirectMessageRecall(t *testing.T) {
	var mode atomic.Int32
	var lastForm map[string]string

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/webim/2/direct_messages/recall.json" {
			http.NotFound(w, r)
			return
		}
		if err := r.ParseForm(); err != nil {
			t.Fatal(err)
		}
		lastForm = map[string]string{
			"id":     r.Form.Get("id"),
			"source": r.Form.Get("source"),
		}
		switch mode.Load() {
		case 0:
			w.Write(jsonBytes(object{"result": true}))
		case 1:
			w.Write(jsonBytes(object{"result": false}))
		case 2:
			w.WriteHeader(400)
			w.Write(jsonBytes(object{"error": "recall timeout", "error_code": 20112}))
		case 3:
			w.WriteHeader(401)
			w.Write(jsonBytes(object{"error": "Auth failed", "error_code": 21301}))
		}
	}))
	defer apiSrv.Close()

	p := &chatProvider{
		cookies: testCookiesForHost("127.0.0.1"),
		client:  &http.Client{},
		apiBase: apiSrv.URL,
	}

	// 1. Success.
	if err := p.performDirectMessageRecall(context.Background(), "5000123456789012"); err != nil {
		t.Fatalf("expected DM recall success, got %v", err)
	}
	if lastForm["id"] != "5000123456789012" || lastForm["source"] != "209678993" {
		t.Fatalf("unexpected recall form: %+v", lastForm)
	}

	// 2. Explicit result=false -> rejected.
	mode.Store(1)
	var pe *providerError
	if err := p.performDirectMessageRecall(context.Background(), "5000123456789012"); !errors.As(err, &pe) || !pe.rejected {
		t.Fatalf("expected rejected providerError for result=false, got %v", err)
	}

	// 3. Business error_code -> rejected, not authExpired.
	mode.Store(2)
	if err := p.performDirectMessageRecall(context.Background(), "5000123456789012"); !errors.As(err, &pe) || !pe.rejected || pe.authExpired || pe.upstreamCode != 20112 {
		t.Fatalf("expected rejected providerError code=20112, got %#v (%v)", pe, err)
	}

	// 4. Auth error -> authExpired.
	mode.Store(3)
	if err := p.performDirectMessageRecall(context.Background(), "5000123456789012"); !errors.As(err, &pe) || !pe.authExpired {
		t.Fatalf("expected authExpired providerError, got %#v (%v)", pe, err)
	}
}

func TestChatProviderDirectMessageVideo(t *testing.T) {
	var initType string
	var initExtprops map[string]any
	var initMediaProps map[string]any
	var coverExtprops map[string]any
	var upAuthHeader string
	var dmSendForm map[string]string

	apiSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/webim/2/multimedia/init.json":
			_ = r.ParseForm()
			initType = r.Form.Get("type")
			_ = json.Unmarshal([]byte(r.Form.Get("extprops")), &initExtprops)
			_ = json.Unmarshal([]byte(r.Form.Get("mediaprops")), &initMediaProps)
			w.Write(jsonBytes(object{"fileToken": "dm-vtok", "auth": "dm-vauth", "pieceSplitLength": 1048576}))
		case "/webim/fileplatform/init.json":
			_ = r.ParseForm()
			_ = json.Unmarshal([]byte(r.Form.Get("extprops")), &coverExtprops)
			w.Write(jsonBytes(object{"fileToken": "dm-ctok"}))
		case "/webim/uploadx.json":
			w.Write(jsonBytes(object{"fid": "dm-cover-fid-77"}))
		case "/webim/2/direct_messages/new.json":
			_ = r.ParseForm()
			dmSendForm = map[string]string{
				"uid":        r.Form.Get("uid"),
				"text":       r.Form.Get("text"),
				"fids":       r.Form.Get("fids"),
				"media_type": r.Form.Get("media_type"),
				"extensions": r.Form.Get("extensions"),
				"source":     r.Form.Get("source"),
			}
			w.Write(jsonBytes(object{"idstr": "90001234"}))
		default:
			http.NotFound(w, r)
		}
	}))
	defer apiSrv.Close()

	upSrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/2/multimedia/upload.json" {
			http.NotFound(w, r)
			return
		}
		upAuthHeader = r.Header.Get("X-Up-Auth")
		w.Write(jsonBytes(object{"fid": "dm-video-fid-88"}))
	}))
	defer upSrv.Close()

	videoBytes := []byte("fake-mp4-bytes")
	hasRealMP4 := false
	if _, err := exec.LookPath("ffmpeg"); err == nil {
		mp4Path := filepath.Join(t.TempDir(), "dm.mp4")
		gen := exec.Command("ffmpeg", "-y", "-f", "lavfi", "-i", "color=c=green:s=64x64:d=0.5", "-c:v", "libx264", "-pix_fmt", "yuv420p", mp4Path)
		if gen.Run() == nil {
			if b, err := os.ReadFile(mp4Path); err == nil && len(b) > 0 {
				videoBytes = b
				hasRealMP4 = true
			}
		}
	}

	p := &chatProvider{
		cookies:     testCookiesForHost("127.0.0.1"),
		client:      &http.Client{},
		apiBase:     apiSrv.URL,
		videoUpBase: upSrv.URL,
	}

	mid, fid, err := p.performDirectMessage(context.Background(), "800055", "", &chatUpload{
		data: videoBytes, name: "clip.mp4", video: true, width: 64, height: 64, duration: 0.5,
	})
	if err != nil {
		t.Fatalf("DM video send failed: %v", err)
	}
	if mid != "90001234" || fid != "dm-video-fid-88" {
		t.Fatalf("unexpected DM video result: mid=%q fid=%q", mid, fid)
	}
	if initType != "dm_attachment_video" {
		t.Fatalf("expected type=dm_attachment_video, got %q", initType)
	}
	if initExtprops["uploadType"] != float64(1) || initExtprops["recipientId"] != "800055" {
		t.Fatalf("unexpected DM video extprops: %+v", initExtprops)
	}
	dmVideoProps, _ := initMediaProps["dm_video_props"].(map[string]any)
	if dmVideoProps["touid"] != "800055" || dmVideoProps["togid"] != float64(0) || dmVideoProps["gid"] != float64(0) {
		t.Fatalf("unexpected dm_video_props: %+v", dmVideoProps)
	}
	if upAuthHeader != "dm-vauth" {
		t.Fatalf("expected X-Up-Auth=dm-vauth, got %q", upAuthHeader)
	}
	if dmSendForm["uid"] != "800055" || dmSendForm["text"] != "分享视频" || dmSendForm["media_type"] != "10" || dmSendForm["fids"] != "dm-video-fid-88" {
		t.Fatalf("unexpected DM video send form: %+v", dmSendForm)
	}
	var ext map[string]any
	if err := json.Unmarshal([]byte(dmSendForm["extensions"]), &ext); err != nil {
		t.Fatalf("invalid extensions json: %v", err)
	}
	if hasRealMP4 {
		if ext["video_pic_fid"] != "dm-cover-fid-77" {
			t.Fatalf("expected extracted video_pic_fid=dm-cover-fid-77, got %+v", ext)
		}
		if coverExtprops["uploadType"] != float64(1) || coverExtprops["recipientId"] != "800055" {
			t.Fatalf("unexpected DM cover extprops: %+v", coverExtprops)
		}
	}
}

func makeMultipartVideoRequest(t *testing.T, videoFirst bool, fields map[string]string, fileField, fileName, contentType string, data []byte) *request {
	t.Helper()
	var buf bytes.Buffer
	w := multipart.NewWriter(&buf)
	writeFile := func() {
		if fileField == "" {
			return
		}
		h := make(map[string][]string)
		h["Content-Disposition"] = []string{`form-data; name="` + fileField + `"; filename="` + fileName + `"`}
		h["Content-Type"] = []string{contentType}
		part, err := w.CreatePart(h)
		if err != nil {
			t.Fatal(err)
		}
		if _, err := part.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	writeFields := func() {
		for k, v := range fields {
			if err := w.WriteField(k, v); err != nil {
				t.Fatal(err)
			}
		}
	}
	if videoFirst {
		writeFile()
		writeFields()
	} else {
		writeFields()
		writeFile()
	}
	w.Close()
	r := httptest.NewRequest("POST", "/api/ui/accounts/a/direct-messages/video", &buf)
	r.Header.Set("Content-Type", w.FormDataContentType())
	return &request{Request: r, w: httptest.NewRecorder()}
}

func TestReadChatVideoValidationAndFieldOrder(t *testing.T) {
	// 1. Video part BEFORE metadata fields and uid -> must still parse width/height/duration/uid.
	reqVideoFirst := makeMultipartVideoRequest(
		t,
		true,
		map[string]string{"uid": "1234567", "width": "1280", "height": "720", "duration": "12.5"},
		"video",
		"clip.mp4",
		"video/mp4",
		[]byte("mp4data"),
	)
	up, uid, err := readChatVideo(reqVideoFirst, true)
	if err != nil {
		t.Fatalf("expected valid video-first DM request, got %v", err)
	}
	if uid != "1234567" || up.width != 1280 || up.height != 720 || up.duration != 12.5 || !up.video {
		t.Fatalf("unexpected parsed DM video: up=%+v uid=%q", up, uid)
	}

	// 2. Empty MP4 -> 400 EMPTY_FILE.
	reqEmpty := makeMultipartVideoRequest(t, false, map[string]string{"uid": "1234567"}, "video", "empty.mp4", "video/mp4", nil)
	if _, _, err := readChatVideo(reqEmpty, true); err == nil {
		t.Fatal("expected error for empty video")
	} else {
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 400 || ae.code != "EMPTY_FILE" {
			t.Fatalf("expected 400 EMPTY_FILE, got %+v", err)
		}
	}

	// 3. Non-MP4 -> 400 INVALID_VIDEO.
	reqWebm := makeMultipartVideoRequest(t, false, map[string]string{"uid": "1234567"}, "video", "clip.webm", "video/webm", []byte("data"))
	if _, _, err := readChatVideo(reqWebm, true); err == nil {
		t.Fatal("expected error for non-mp4")
	} else {
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 400 || ae.code != "INVALID_VIDEO" {
			t.Fatalf("expected 400 INVALID_VIDEO, got %+v", err)
		}
	}

	// 4. Invalid UID for DM -> 400.
	reqBadUID := makeMultipartVideoRequest(
		t,
		false,
		map[string]string{"uid": "not-numeric", "width": "640", "height": "360", "duration": "5"},
		"video",
		"clip.mp4",
		"video/mp4",
		[]byte("data"),
	)
	if _, _, err := readChatVideo(reqBadUID, true); err == nil {
		t.Fatal("expected error for non-numeric uid")
	} else {
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 400 {
			t.Fatalf("expected 400 for invalid uid, got %+v", err)
		}
	}

	// 5. Duration >= 300s -> 400 INVALID_VIDEO_METADATA.
	reqLong := makeMultipartVideoRequest(
		t,
		false,
		map[string]string{"uid": "1234567", "width": "640", "height": "360", "duration": "301"},
		"video",
		"long.mp4",
		"video/mp4",
		[]byte("data"),
	)
	if _, _, err := readChatVideo(reqLong, true); err == nil {
		t.Fatal("expected error for duration >= 300")
	} else {
		var ae apiError
		if !errors.As(err, &ae) || ae.status != 400 || ae.code != "INVALID_VIDEO_METADATA" {
			t.Fatalf("expected 400 INVALID_VIDEO_METADATA, got %+v", err)
		}
	}
}

func TestChatDMWritePathMatching(t *testing.T) {
	cases := []struct {
		path    string
		want    bool
		sub3    string
		sub4    string
		sub5    string
	}{
		{"/api/ui/accounts/acc1/direct-messages", true, "", "", ""},
		{"/api/v1/accounts/acc1/direct-messages/image", true, "/image", "", ""},
		{"/api/ui/accounts/acc1/direct-messages/file", true, "/file", "", ""},
		{"/api/v1/accounts/acc1/direct-messages/video", true, "/video", "", ""},
		{"/api/ui/accounts/acc1/direct-messages/5000123/recall", true, "", "5000123", "recall"},
		{"/api/v1/accounts/acc1/direct-messages/5000123/recall", true, "", "5000123", "recall"},
		{"/api/ui/accounts/acc1/direct-messages/5000123/destroy", false, "", "", ""},
		{"/api/ui/accounts/acc1/direct-messages/block", false, "", "", ""},
	}
	for _, tc := range cases {
		m := chatDMWritePath.FindStringSubmatch(tc.path)
		if (m != nil) != tc.want {
			t.Errorf("chatDMWritePath(%q) matched=%v, want %v", tc.path, m != nil, tc.want)
			continue
		}
		if m != nil && (m[3] != tc.sub3 || m[4] != tc.sub4 || m[5] != tc.sub5) {
			t.Errorf("chatDMWritePath(%q) groups=(%q,%q,%q), want (%q,%q,%q)", tc.path, m[3], m[4], m[5], tc.sub3, tc.sub4, tc.sub5)
		}
	}
}
