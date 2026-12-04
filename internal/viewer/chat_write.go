package viewer

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/tls"
	"crypto/x509"
	"database/sql"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"mime/multipart"
	"net/http"
	"net/url"
	"os"
	"os/exec"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
	"weibogroup/src/weibo/certs"

	"github.com/google/uuid"
)

func (s *Server) registerChatWrites() {
	for _, prefix := range []string{"/api/ui", "/api/v1"} {
		for _, suffix := range []string{"", "/image", "/video", "/{messageId}/recall"} {
			s.route("chat-write", "POST", prefix+"/accounts/{accountId}/groups/{groupId}/messages"+suffix, s.chatWrite)
		}
	}
}

var requestKeyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

var chatWritePath = regexp.MustCompile(`^/api/(ui|v1)/accounts/([^/]+)/groups/([^/]+)/messages(?:(/image|/video)|/([^/]+)/recall)?$`)

// Inspect the final forwarded route. Released TS cannot accept a new keyed
// write, but switching writers must not discard an already committed result.
func (s *Server) guardSendReceipt(w http.ResponseWriter, r *http.Request) bool {
	key := r.Header.Get("Idempotency-Key")
	match := chatWritePath.FindStringSubmatch(r.URL.Path)
	if r.Method != "POST" || key == "" || match == nil {
		return false
	}
	if s.db == nil {
		send(w, 503, object{"code": "SEND_RECEIPT_UNAVAILABLE", "error": "Cannot check saved send receipt"})
		return true
	}
	req := &request{Request: r, routeMethod: "POST", q: viewerQuery(r.URL), w: w, receiptOnly: true}
	req.SetPathValue("accountId", match[2])
	req.SetPathValue("groupId", match[3])
	req.SetPathValue("messageId", match[5])
	path := "/api/v1/accounts/:accountId/groups/:groupId/messages" + match[4]
	if match[5] != "" {
		path += "/:messageId/recall"
	}
	id, err := s.authorize(req)
	if err == nil {
		select {
		case s.chatSlots <- struct{}{}:
			defer func() { <-s.chatSlots }()
		default:
			err = apiError{503, "SEND_BUSY", "Message sender is busy"}
		}
	}
	var result any
	c, ok := s.schemas["POST "+path]
	if err == nil && !ok {
		err = errors.New("missing send receipt schema")
	}
	if err == nil {
		err = c.validate(req)
	}
	if err == nil {
		result, err = s.chatWrite(req)
	}
	status := req.status
	if status == 0 {
		status = 200
	}
	code := ""
	if err != nil {
		ae := apiError{503, "SEND_RECEIPT_UNAVAILABLE", "Cannot check saved send receipt"}
		errors.As(err, &ae)
		status, code = ae.status, ae.code
		result = object{"code": ae.code, "error": ae.message}
	}
	if id != 0 && !s.shadow {
		s.audit(req, id, path, c.OperationID, status, code, 0)
	}
	send(w, status, result)
	return true
}

type chatUpload struct {
	data                    []byte
	name                    string
	video                   bool
	width, height, duration float64
}

func (s *Server) chatWrite(r *request) (any, error) {
	a, g := r.PathValue("accountId"), r.PathValue("groupId")
	var err error
	operation := "text"
	var attachment *chatUpload
	if strings.HasSuffix(r.URL.Path, "/image") {
		operation = "image"
		encoded, _, _ := strings.Cut(txt(r.body["image"]), "=")
		encoded = regexp.MustCompile(`[^A-Za-z0-9+/_-]`).ReplaceAllString(encoded, "")
		encoded = strings.NewReplacer("-", "+", "_", "/").Replace(encoded)
		if len(encoded)%4 == 1 {
			encoded = encoded[:len(encoded)-1]
		}
		data, e := base64.RawStdEncoding.DecodeString(encoded)
		if e != nil || len(data) == 0 {
			return nil, apiError{400, "INVALID_IMAGE", "Image payload is empty or not valid base64"}
		}
		if len(data) > 25*1024*1024 {
			return nil, apiError{413, "IMAGE_TOO_LARGE", "Image exceeds the 26214400 byte limit"}
		}
		attachment = &chatUpload{data: data, name: txt(r.body["fileName"])}
	} else if strings.HasSuffix(r.URL.Path, "/video") {
		operation = "video"
		attachment, err = readChatVideo(r)
		if err != nil {
			return nil, err
		}
	} else if r.PathValue("messageId") != "" {
		operation = "recall"
	}
	key := r.Header.Get("Idempotency-Key")
	if key == "" {
		key = uuid.NewString()
	}
	if !requestKeyPattern.MatchString(key) {
		return nil, invalid("Idempotency-Key must contain 1 to 128 letters, digits, underscores or hyphens")
	}
	hashInput := []any{a, g, operation, r.body, r.PathValue("messageId")}
	if attachment != nil {
		hashInput = append(hashInput, attachment.name, digest(string(attachment.data)), attachment.width, attachment.height, attachment.duration)
	}
	hash := digest(string(jsonBytes(hashInput)))
	r.w.Header().Set("Idempotency-Key", key)
	if result, handled, err := s.replaySend(r, key, hash); handled || err != nil {
		return result, err
	}
	var cookies, workerKey string
	var archived bool
	err = s.db.QueryRowContext(r.Context(), `select coalesce(cookies_json,''),archived_at is not null,coalesce(nullif(config_id,''),account_id) from accounts where owner_user_id=$1 and account_id=$2`, r.owner, a).Scan(&cookies, &archived, &workerKey)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, accountMissing
	}
	if err != nil {
		return nil, err
	}
	if r.receiptOnly {
		r.w.Header().Set("X-Send-State", "not-accepted")
		return nil, apiError{503, "LEGACY_KEYED_SEND_UNAVAILABLE", "This retry was not accepted by the legacy writer; retain the original key and result until verified"}
	}
	if archived {
		return nil, errors.New("account is archived")
	}
	hosts := []string{"https://api.weibo.com/webim/groupchat/send_message.json"}
	if operation != "recall" {
		hosts = append(hosts, "https://web.im.weibo.com/im/handshake")
	}
	if operation == "recall" {
		hosts = []string{"https://api.weibo.com/webim/groupchat/recall.json"}
	}
	if operation == "image" {
		hosts = append(hosts, "https://api.weibo.com/webim/fileplatform/init.json", "https://api.weibo.com/webim/uploadx.json")
	}
	if operation == "video" {
		hosts = append(hosts, "https://api.weibo.com/webim/2/multimedia/init.json")
	}
	for _, host := range hosts {
		u, _ := url.Parse(host)
		if mediaCookies(cookies, u) == "" {
			return nil, apiError{500, "SEND_NOT_SENT", "Saved Weibo credentials are required before sending"}
		}
	}

	// Admission is durable before any provider call. An in-progress receipt is
	// never replayed, including after a crash or a lost result commit.
	var inserted string
	err = s.db.QueryRowContext(r.Context(), `insert into viewer_send_receipts(owner_user_id,request_key,account_id,group_id,request_hash,operation,state,created_at,updated_at) values($1,$2,$3,$4,$5,$6,'accepted',`+epoch+`,`+epoch+`) on conflict(owner_user_id,request_key) do update set state='accepted',result=null,status_code=null,updated_at=`+epoch+` where viewer_send_receipts.state='not-sent' and viewer_send_receipts.request_hash=excluded.request_hash returning request_key`, r.owner, key, a, g, hash, operation).Scan(&inserted)
	r.w.Header().Set("Idempotency-Key", key)
	if errors.Is(err, sql.ErrNoRows) {
		result, _, err := s.replaySend(r, key, hash)
		return result, err
	}
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	provider := &chatProvider{db: s.db, workerKey: workerKey, cookies: cookies, client: &http.Client{CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	var event object
	event, err = provider.perform(ctx, a, g, operation, txt(r.body["content"]), r.PathValue("messageId"), attachment)
	result := object{"ok": true, "event": event}
	state, status := "succeeded", 200
	if err != nil {
		state, status = "unknown", 500
		result = object{"code": "INTERNAL_ERROR", "error": "Internal server error"}
		r.w.Header().Set("X-Send-State", "unknown")
		if !provider.attempted {
			state = "not-sent"
			result = object{"code": "SEND_NOT_SENT", "error": "Send failed before any provider request"}
			r.w.Header().Set("X-Send-State", "not-sent")
		}
	}
	// Keep successful acceptance and the collector's refresh command together.
	finish, cancelFinish := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelFinish()
	commitErr := transaction(finish, s.db, func(tx *sql.Tx) error {
		if _, e := tx.ExecContext(finish, `update viewer_send_receipts set state=$3,result=$4::jsonb,status_code=$5,updated_at=`+epoch+` where owner_user_id=$1 and request_key=$2`, r.owner, key, state, string(jsonBytes(result)), status); e != nil {
			return e
		}
		if state == "succeeded" {
			if _, e := tx.ExecContext(finish, `update crawl_commands set status='expired',error=case when status='running' then 'command expired before collector completed it' else 'command expired before collector claimed it' end,updated_at=`+epoch+` where account_id=$1 and group_id=$2 and kind='sync-latest' and status in ('pending','running') and expires_at<=`+epoch, a, g); e != nil {
				return e
			}
			_, e := tx.ExecContext(finish, `insert into crawl_commands(account_id,group_id,kind,status,payload_json,expires_at,created_at,updated_at) select g.account_id,g.group_id,'sync-latest','pending','{"count":20}',`+epoch+`+$4::int,`+epoch+`,`+epoch+` from groups g join accounts a using(account_id) where g.account_id=$1 and g.group_id=$2 and a.owner_user_id=$3 on conflict do nothing`, a, g, r.owner, int64(math.Ceil(viewerRequestTimeout("CRAWL_COMMAND_WAIT_TIMEOUT_MS", 5*time.Second).Seconds())))
			return e
		}
		return nil
	})
	if commitErr != nil {
		return nil, apiError{503, "SEND_RESULT_UNKNOWN", "Send result could not be committed; reconcile before attempting another delivery"}
	}
	r.status = status
	return result, nil
}
func (s *Server) replaySend(r *request, key, hash string) (any, bool, error) {
	var previous, state string
	var result []byte
	var status sql.NullInt64
	err := s.db.QueryRowContext(r.Context(), `select request_hash,state,result,status_code from viewer_send_receipts where owner_user_id=$1 and request_key=$2`, r.owner, key).Scan(&previous, &state, &result, &status)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, false, nil
	}
	if err != nil {
		return nil, true, err
	}
	if previous != hash {
		return nil, true, apiError{409, "SEND_REQUEST_CONFLICT", "Idempotency key was already used for a different request"}
	}
	if state == "succeeded" || state == "failed" {
		r.status = int(status.Int64)
		return json.RawMessage(result), true, nil
	}
	if state == "not-sent" {
		return nil, false, nil
	}
	return nil, true, apiError{503, "SEND_RESULT_UNKNOWN", "Send was accepted; reconcile the saved receipt before attempting another delivery"}
}

func readChatVideo(r *request) (*chatUpload, error) {
	if !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "multipart/form-data") {
		return nil, apiError{400, "INVALID_CONTENT_TYPE", "Expected multipart/form-data"}
	}
	r.Body = http.MaxBytesReader(r.w, r.Body, 101*1024*1024)
	reader, err := r.MultipartReader()
	if err != nil {
		return nil, apiError{400, "INVALID_CONTENT_TYPE", "Expected multipart/form-data"}
	}
	fields := map[string]string{}
	var upload *chatUpload
	parts := 0
	for {
		part, e := reader.NextPart()
		if e == io.EOF {
			break
		}
		if e != nil {
			return nil, e
		}
		parts++
		if parts > 4 {
			return nil, apiError{413, "FST_PARTS_LIMIT", "reach parts limit"}
		}
		if part.FileName() == "" {
			b, e := io.ReadAll(io.LimitReader(part, 1025))
			part.Close()
			if e != nil || len(b) > 1024 {
				return nil, invalid("Video metadata field is too large")
			}
			fields[part.FormName()] = string(b)
			continue
		}
		if upload != nil {
			return nil, apiError{413, "FST_FILES_LIMIT", "reach files limit"}
		}
		partType, _, _ := mime.ParseMediaType(part.Header.Get("Content-Type"))
		if part.FormName() != "video" || partType != "video/mp4" || !strings.HasSuffix(strings.ToLower(part.FileName()), ".mp4") {
			return nil, apiError{400, "INVALID_VIDEO", "Weibo chat only supports MP4 video files"}
		}
		data, e := io.ReadAll(io.LimitReader(part, 100*1024*1024+1))
		part.Close()
		if e != nil {
			return nil, e
		}
		if len(data) > 100*1024*1024 {
			return nil, apiError{413, "FST_REQ_FILE_TOO_LARGE", "request file too large"}
		}
		upload = &chatUpload{data: data, name: filepath.Base(part.FileName()), video: true}
		upload.width, _ = strconv.ParseFloat(fields["width"], 64)
		upload.height, _ = strconv.ParseFloat(fields["height"], 64)
		upload.duration, _ = strconv.ParseFloat(fields["duration"], 64)
	}
	if upload == nil {
		return nil, apiError{400, "NO_FILE", "No video file provided"}
	}
	if !(!math.IsInf(upload.width, 0) && !math.IsInf(upload.height, 0) && upload.width > 0 && upload.height > 0 && upload.duration > 0 && upload.duration < 300) {
		// ffprobe reads a private seekable file, under the same bounded lifetime as
		// ffmpeg; supplied metadata retains the released fast path.
		dir, e := os.MkdirTemp("", "viewer-video-")
		if e != nil {
			return nil, e
		}
		defer os.RemoveAll(dir)
		file := filepath.Join(dir, "video.mp4")
		if e = os.WriteFile(file, upload.data, 0600); e != nil {
			return nil, e
		}
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", file)
		out := &cappedOutput{limit: 64 * 1024, cancel: cancel}
		cmd.Stdout = out
		cmd.Stderr = io.Discard
		cmd.WaitDelay = time.Second
		if cmd.Run() != nil {
			return nil, apiError{400, "INVALID_VIDEO_METADATA", "Could not read MP4 metadata"}
		}
		var info struct {
			Streams []struct{ Width, Height float64 }
			Format  struct{ Duration string }
		}
		if json.Unmarshal(out.Bytes(), &info) == nil && len(info.Streams) > 0 {
			upload.width = info.Streams[0].Width
			upload.height = info.Streams[0].Height
			upload.duration, _ = strconv.ParseFloat(info.Format.Duration, 64)
		}
	}
	if !(!math.IsInf(upload.width, 0) && !math.IsInf(upload.height, 0) && upload.width > 0 && upload.height > 0 && upload.duration > 0 && upload.duration < 300) {
		return nil, apiError{400, "INVALID_VIDEO_METADATA", "Video metadata is invalid or duration is at least 5 minutes"}
	}
	return upload, nil
}

type chatProvider struct {
	db        *sql.DB
	workerKey string
	attempted bool
	cookies   string
	client    *http.Client
}

func (p *chatProvider) call(ctx context.Context, target string, body io.Reader, contentType string, headers map[string]string) (any, error) {
	u, err := url.Parse(target)
	if err != nil {
		return nil, err
	}
	timeout := viewerRequestTimeout("WEIBO_REQUEST_TIMEOUT_MS", 30*time.Second)
	if strings.HasSuffix(u.Path, "/uploadx.json") || strings.HasSuffix(u.Path, "/upload.json") {
		timeout = 60 * time.Second
	}
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, "POST", target, body)
	if err != nil {
		return nil, err
	}
	cookie := mediaCookies(p.cookies, u)
	if cookie == "" && u.Hostname() != "up.video.weibocdn.com" {
		return nil, errors.New("missing saved cookies")
	}
	for k, v := range map[string]string{"Cookie": cookie, "Referer": "https://api.weibo.com/chat", "Origin": "https://api.weibo.com", "User-Agent": mediaUserAgent(), "Accept": "application/json, text/plain, */*", "Accept-Language": "zh-CN,zh;q=0.9", "Content-Type": contentType} {
		if v != "" {
			req.Header.Set(k, v)
		}
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	client := p.client
	if u.Hostname() == "web.im.weibo.com" {
		roots, e := x509.SystemCertPool()
		if e != nil {
			return nil, e
		}
		pem := certs.WebIM
		if path := os.Getenv("WEIBO_WEBIM_CA_PATH"); path != "" {
			pem, e = os.ReadFile(path)
			if e != nil {
				return nil, e
			}
		}
		if !roots.AppendCertsFromPEM(pem) {
			return nil, errors.New("invalid WebIM CA")
		}
		transport := http.DefaultTransport.(*http.Transport).Clone()
		transport.TLSClientConfig = &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12}
		defer transport.CloseIdleConnections()
		copy := *p.client
		copy.Transport = transport
		client = &copy
	}
	if p.db != nil {
		if _, err := p.db.ExecContext(ctx, `insert into worker_heartbeats(worker_key,owner,session_status,breaker_state,last_beat_at,requests_last_min,external_requests_pending,updated_at) values($1,'external','unknown','closed',0,0,1,`+epoch+`) on conflict(worker_key) do update set external_requests_pending=worker_heartbeats.external_requests_pending+1,updated_at=excluded.updated_at`, p.workerKey); err != nil {
			return nil, err
		}
	}
	p.attempted = true
	resp, err := client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 2*1024*1024+1))
	if err != nil || len(data) > 2*1024*1024 {
		return nil, errors.New("invalid provider response")
	}
	var value any
	decoder := json.NewDecoder(bytes.NewReader(data))
	decoder.UseNumber()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || decoder.Decode(&value) != nil {
		return nil, errors.New("provider request failed")
	}
	if object, ok := value.(map[string]any); ok && (object["error"] != nil || object["error_code"] != nil) {
		return nil, errors.New("provider rejected request")
	}
	return value, nil
}
func (p *chatProvider) form(ctx context.Context, target string, fields url.Values) (object, error) {
	result, err := p.call(ctx, target, strings.NewReader(strings.ReplaceAll(fields.Encode(), "+", "%20")), "application/x-www-form-urlencoded", nil)
	value, _ := result.(map[string]any)
	return value, err
}
func (p *chatProvider) perform(ctx context.Context, a, g, operation, content, mid string, upload *chatUpload) (object, error) {
	event := object{"type": "group-updated", "accountId": a, "groupId": g, "source": "viewer-send"}
	if operation == "recall" {
		_, err := p.form(ctx, "https://api.weibo.com/webim/groupchat/recall.json", url.Values{"gid": {g}, "mid": {mid}, "source": {"209678993"}})
		event["source"] = "viewer-recall"
		return event, err
	}
	fid := ""
	if upload != nil {
		var err error
		fid, err = p.upload(ctx, g, upload)
		if err != nil {
			return nil, err
		}
	}
	handshake, err := p.call(ctx, "https://web.im.weibo.com/im/handshake", strings.NewReader(`[{"id":"1","version":"1.0","minimumVersion":"1.0","channel":"/meta/handshake","supportedConnectionTypes":["long-polling","callback-polling"],"advice":{"timeout":60000,"interval":0}}]`), "application/json;charset=UTF-8", nil)
	if err != nil {
		return nil, err
	}
	items, ok := handshake.([]any)
	if !ok || len(items) == 0 {
		return nil, errors.New("invalid handshake")
	}
	first, _ := items[0].(map[string]any)
	if first["successful"] != true || txt(first["clientId"]) == "" {
		return nil, errors.New("invalid handshake")
	}
	annotations := object{"webchat": 1, "clientid": first["clientId"]}
	fields := url.Values{"setTimeout": {"50"}, "content": {content}, "id": {g}, "media_type": {"0"}, "is_encoded": {"0"}, "source": {"209678993"}}
	if upload != nil {
		fields.Del("setTimeout")
		fields.Del("is_encoded")
		fields.Set("fids", fid)
		fields.Set("return_detail", "1")
		fields.Set("content", "分享图片")
		fields.Set("media_type", "1")
		if upload.video {
			fields.Set("content", "分享视频")
			fields.Set("media_type", "10")
			annotations["video_pic_fid"] = ""
		}
	}
	fields.Set("annotations", string(jsonBytes(annotations)))
	result, err := p.form(ctx, "https://api.weibo.com/webim/groupchat/send_message.json", fields)
	if err != nil {
		return nil, err
	}
	if result["mid"] != nil {
		event["newestMessageId"] = fmt.Sprint(result["mid"])
	}
	return event, nil
}
func md5Hex(b []byte) string { sum := md5.Sum(b); return hex.EncodeToString(sum[:]) }
func (p *chatProvider) upload(ctx context.Context, g string, u *chatUpload) (string, error) {
	checksum := md5Hex(u.data)
	fields := url.Values{"extprops": {string(jsonBytes(object{"uploadType": 3, "recipientId": g}))}, "length": {strconv.Itoa(len(u.data))}, "name": {u.name}, "type": {"dm_attachment_pic"}, "md5": {checksum}, "check": {checksum}, "source": {"209678993"}}
	endpoint := "https://api.weibo.com/webim/fileplatform/init.json"
	if u.video {
		endpoint = "https://api.weibo.com/webim/2/multimedia/init.json"
		fields.Set("type", "dm_attachment_video")
		fields.Set("mediaprops", string(jsonBytes(object{"raw_md5": checksum, "video_type": "dm_video", "screenshot": 1, "width": u.width, "height": u.height, "duration": u.duration, "dm_video_props": object{"togid": g, "touid": 0, "gid": 0}})))
	}
	init, err := p.form(ctx, endpoint, fields)
	if err != nil {
		return "", err
	}
	token := txt(init["fileToken"])
	if token == "" {
		return "", errors.New("missing file token")
	}
	common := url.Values{"name": {u.name}, "chunk": {"0"}, "chunks": {"1"}, "source": {"209678993"}, "filelength": {""}, "filecheck": {""}, "filetoken": {token}, "startloc": {"0"}, "selectId": {g}, "percent": {""}}
	if !u.video {
		var buffer bytes.Buffer
		writer := multipart.NewWriter(&buffer)
		for k, v := range common {
			if err = writer.WriteField(k, v[0]); err != nil {
				return "", err
			}
		}
		file, e := writer.CreateFormFile("file", u.name)
		if e != nil {
			return "", e
		}
		if _, e = file.Write(u.data); e != nil {
			return "", e
		}
		writer.Close()
		result, e := p.call(ctx, "https://api.weibo.com/webim/uploadx.json?source=209678993&is_chunk=1", &buffer, writer.FormDataContentType(), nil)
		if e != nil {
			return "", e
		}
		obj, _ := result.(map[string]any)
		if obj["fid"] == nil {
			return "", errors.New("missing fid")
		}
		return fmt.Sprint(obj["fid"]), nil
	}
	auth := txt(init["auth"])
	piece, _ := strconv.Atoi(fmt.Sprint(init["pieceSplitLength"]))
	if piece <= 0 {
		piece, _ = strconv.Atoi(fmt.Sprint(init["length"]))
		piece *= 1024
	}
	if auth == "" || piece <= 0 {
		return "", errors.New("invalid video upload parameters")
	}
	chunks := max(1, (len(u.data)+piece-1)/piece)
	fid := ""
	for i := 0; i < chunks; i++ {
		start := i * piece
		data := u.data[start:min(len(u.data), start+piece)]
		common.Set("chunk", strconv.Itoa(i))
		common.Set("chunks", strconv.Itoa(chunks))
		common.Set("startloc", strconv.Itoa(start))
		common.Set("check", checksum)
		common.Set("sectioncheck", md5Hex(data))
		result, e := p.call(ctx, "https://up.video.weibocdn.com/2/multimedia/upload.json?"+common.Encode(), bytes.NewReader(data), "", map[string]string{"X-Up-Auth": auth})
		if e != nil {
			return "", e
		}
		obj, _ := result.(map[string]any)
		if obj["fid"] != nil {
			fid = fmt.Sprint(obj["fid"])
		}
	}
	if fid == "" {
		return "", errors.New("missing video fid")
	}
	return fid, nil
}

func viewerRequestTimeout(name string, fallback time.Duration) time.Duration {
	if value, err := strconv.ParseFloat(os.Getenv(name), 64); err == nil && value > 0 && value <= math.MaxInt32 {
		return time.Duration(value * float64(time.Millisecond))
	}
	return fallback
}
