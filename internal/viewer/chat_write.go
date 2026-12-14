package viewer

import (
	"bytes"
	"context"
	"crypto/md5"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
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
	"unicode/utf8"
	"weibogroup/internal/weiboclient"
	"weibogroup/src/weibo/certs"

	"github.com/google/uuid"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
)

var chatWriteTransport = weiboclient.NewWeiboHTTPTransport()

func (s *Server) registerChatWrites() {
	for _, prefix := range []string{"/api/ui", "/api/v1"} {
		for _, suffix := range []string{"", "/image", "/video", "/file", "/{messageId}/recall", "/{messageId}/attitude"} {
			s.route("chat-write", "POST", prefix+"/accounts/{accountId}/groups/{groupId}/messages"+suffix, s.chatWrite)
		}
		for _, suffix := range []string{"", "/image", "/file", "/video", "/{messageId}/recall"} {
			s.route("chat-write", "POST", prefix+"/accounts/{accountId}/direct-messages"+suffix, s.chatWrite)
		}
	}
}

var requestKeyPattern = regexp.MustCompile(`^[A-Za-z0-9_-]{1,128}$`)

var chatGroupWritePath = regexp.MustCompile(`^/api/(ui|v1)/accounts/([^/]+)/groups/([^/]+)/messages(?:(/image|/video|/file)|/([^/]+)/(recall|attitude))?$`)
var chatDMWritePath = regexp.MustCompile(`^/api/(ui|v1)/accounts/([^/]+)/direct-messages(?:(/image|/file|/video)|/([^/]+)/(recall))?$`)

// Inspect the final forwarded route. Released TS cannot accept a new keyed
// write, but switching writers must not discard an already committed result.
func (s *Server) guardSendReceipt(w http.ResponseWriter, r *http.Request) bool {
	key := r.Header.Get("Idempotency-Key")
	if r.Method != "POST" || key == "" {
		return false
	}
	var path string
	var groupMatch = chatGroupWritePath.FindStringSubmatch(r.URL.Path)
	var dmMatch = chatDMWritePath.FindStringSubmatch(r.URL.Path)
	if groupMatch == nil && dmMatch == nil {
		return false
	}
	if s.orm == nil {
		send(w, 503, object{"code": "SEND_RECEIPT_UNAVAILABLE", "error": "Cannot check saved send receipt"})
		return true
	}
	req := &request{Request: r, routeMethod: "POST", q: viewerQuery(r.URL), w: w, receiptOnly: true}
	if groupMatch != nil {
		req.SetPathValue("accountId", groupMatch[2])
		req.SetPathValue("groupId", groupMatch[3])
		req.SetPathValue("messageId", groupMatch[5])
		path = "/api/v1/accounts/:accountId/groups/:groupId/messages" + groupMatch[4]
		if groupMatch[5] != "" {
			path += "/:messageId/" + groupMatch[6]
		}
	} else {
		req.SetPathValue("accountId", dmMatch[2])
		path = "/api/v1/accounts/:accountId/direct-messages" + dmMatch[3]
		if dmMatch[4] != "" {
			req.SetPathValue("messageId", dmMatch[4])
			path += "/:messageId/" + dmMatch[5]
		}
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
	file                    bool
	width, height, duration float64
}

var chatImageBase64Strip = regexp.MustCompile(`[^A-Za-z0-9+/_-]`)

func decodeChatImage(raw, fileName string) (*chatUpload, error) {
	encoded, _, _ := strings.Cut(raw, "=")
	encoded = chatImageBase64Strip.ReplaceAllString(encoded, "")
	encoded = strings.NewReplacer("-", "+", "_", "/").Replace(encoded)
	if len(encoded)%4 == 1 {
		encoded = encoded[:len(encoded)-1]
	}
	data, err := base64.RawStdEncoding.DecodeString(encoded)
	if err != nil || len(data) == 0 {
		return nil, apiError{400, "INVALID_IMAGE", "Image payload is empty or not valid base64"}
	}
	if len(data) > 25*1024*1024 {
		return nil, apiError{413, "IMAGE_TOO_LARGE", "Image exceeds the 26214400 byte limit"}
	}
	return &chatUpload{data: data, name: fileName}, nil
}

func (s *Server) chatWrite(r *request) (any, error) {
	a, g := r.PathValue("accountId"), r.PathValue("groupId")
	var err error
	operation := "text"
	isDM := false
	dmUID := ""
	attitude := ""
	attitudeType := 1
	var attachment *chatUpload
	switch {
	case strings.HasSuffix(r.URL.Path, "/direct-messages"):
		operation = "dm-text"
		isDM = true
		dmUID = txt(r.body["uid"])
	case strings.HasSuffix(r.URL.Path, "/direct-messages/image"):
		operation = "dm-image"
		isDM = true
		dmUID = txt(r.body["uid"])
		attachment, err = decodeChatImage(txt(r.body["image"]), txt(r.body["fileName"]))
		if err != nil {
			return nil, err
		}
	case strings.HasSuffix(r.URL.Path, "/direct-messages/file"):
		operation = "dm-file"
		isDM = true
		attachment, dmUID, err = readChatFile(r, true)
		if err != nil {
			return nil, err
		}
	case strings.HasSuffix(r.URL.Path, "/direct-messages/video"):
		operation = "dm-video"
		isDM = true
		attachment, dmUID, err = readChatVideo(r, true)
		if err != nil {
			return nil, err
		}
	case strings.Contains(r.URL.Path, "/direct-messages/") && strings.HasSuffix(r.URL.Path, "/recall"):
		operation = "dm-recall"
		isDM = true
		dmUID = "recall"
	case strings.HasSuffix(r.URL.Path, "/image"):
		operation = "image"
		attachment, err = decodeChatImage(txt(r.body["image"]), txt(r.body["fileName"]))
		if err != nil {
			return nil, err
		}
	case strings.HasSuffix(r.URL.Path, "/video"):
		operation = "video"
		attachment, _, err = readChatVideo(r, false)
		if err != nil {
			return nil, err
		}
	case strings.HasSuffix(r.URL.Path, "/file"):
		operation = "file"
		attachment, _, err = readChatFile(r, false)
		if err != nil {
			return nil, err
		}
	case strings.HasSuffix(r.URL.Path, "/attitude"):
		operation = "attitude"
		attitude = txt(r.body["attitude"])
		if strings.TrimSpace(attitude) == "" || utf8.RuneCountInString(attitude) > 32 || strings.ContainsAny(attitude, "[]\r\n") {
			return nil, invalid("body/attitude must be a non-empty emoji name without brackets")
		}
		if rawType, ok := r.body["type"]; ok && rawType != nil {
			switch n := rawType.(type) {
			case float64:
				attitudeType = int(n)
			case int:
				attitudeType = n
			default:
				return nil, invalid("body/type must be 1 or 2")
			}
			if attitudeType != 1 && attitudeType != 2 {
				return nil, invalid("body/type must be 1 or 2")
			}
		}
	case r.PathValue("messageId") != "":
		operation = "recall"
	}
	receiptGroup := g
	if isDM {
		receiptGroup = "dm:" + dmUID
	}
	key := r.Header.Get("Idempotency-Key")
	if key == "" {
		key = uuid.NewString()
	}
	if !requestKeyPattern.MatchString(key) {
		return nil, invalid("Idempotency-Key must contain 1 to 128 letters, digits, underscores or hyphens")
	}
	hashInput := []any{a, receiptGroup, operation, r.body, r.PathValue("messageId")}
	if attachment != nil {
		hashInput = append(hashInput, attachment.name, digest(string(attachment.data)), attachment.width, attachment.height, attachment.duration)
	}
	hash := digest(string(jsonBytes(hashInput)))
	r.w.Header().Set("Idempotency-Key", key)
	if result, handled, err := s.replaySend(r, key, hash); handled || err != nil {
		return result, err
	}
	var acctRow struct {
		Cookies   string `gorm:"column:cookies"`
		UID       string `gorm:"column:uid"`
		Archived  bool   `gorm:"column:archived"`
		WorkerKey string `gorm:"column:worker_key"`
	}
	err = s.gdb(r.Context()).Model(&models.Account{}).
		Where("owner_user_id = ? AND account_id = ?", r.owner, a).
		Select("COALESCE(cookies_json, '') AS cookies, COALESCE(uid, '') AS uid, archived_at IS NOT NULL AS archived, COALESCE(NULLIF(config_id, ''), account_id) AS worker_key").
		Take(&acctRow).Error
	if isNotFound(err) {
		return nil, accountMissing
	}
	if err != nil {
		return nil, err
	}
	cookies, archived, workerKey := acctRow.Cookies, acctRow.Archived, acctRow.WorkerKey
	if r.receiptOnly {
		r.w.Header().Set("X-Send-State", "not-accepted")
		return nil, apiError{503, "LEGACY_KEYED_SEND_UNAVAILABLE", "This retry was not accepted by the legacy writer; retain the original key and result until verified"}
	}
	if archived {
		return nil, apiError{400, "ACCOUNT_ARCHIVED", "Account is archived"}
	}
	var hosts []string
	switch operation {
	case "recall":
		hosts = []string{"https://api.weibo.com/webim/groupchat/recall.json"}
	case "attitude":
		hosts = []string{"https://api.weibo.com/webim/groupchat/attitude.json"}
	case "dm-recall":
		hosts = []string{"https://api.weibo.com/webim/2/direct_messages/recall.json"}
	case "dm-text":
		hosts = []string{"https://api.weibo.com/webim/2/direct_messages/new.json"}
	case "dm-image", "dm-file":
		hosts = []string{
			"https://api.weibo.com/webim/2/direct_messages/new.json",
			"https://api.weibo.com/webim/fileplatform/init.json",
			"https://api.weibo.com/webim/uploadx.json",
		}
	case "dm-video":
		hosts = []string{
			"https://api.weibo.com/webim/2/direct_messages/new.json",
			"https://api.weibo.com/webim/2/multimedia/init.json",
		}
	case "image", "file":
		hosts = []string{
			"https://api.weibo.com/webim/groupchat/send_message.json",
			"https://api.weibo.com/webim/fileplatform/init.json",
			"https://api.weibo.com/webim/uploadx.json",
		}
	case "video":
		hosts = []string{
			"https://api.weibo.com/webim/groupchat/send_message.json",
			"https://api.weibo.com/webim/2/multimedia/init.json",
		}
	default:
		hosts = []string{"https://api.weibo.com/webim/groupchat/send_message.json"}
	}
	for _, host := range hosts {
		u, _ := url.Parse(host)
		if mediaCookies(cookies, u) == "" {
			return nil, apiError{500, "SEND_NOT_SENT", "Saved Weibo credentials are required before sending"}
		}
	}

	// Admission is durable before any provider call. An in-progress receipt is
	// never replayed, including after a crash or a lost result commit.
	now := time.Now().Unix()
	receipt := models.ViewerSendReceipt{
		OwnerUserID: r.owner,
		RequestKey:  key,
		AccountID:   a,
		GroupID:     receiptGroup,
		RequestHash: hash,
		Operation:   operation,
		State:       "accepted",
		CreatedAt:   now,
		UpdatedAt:   now,
	}
	admitRes := s.gdb(r.Context()).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "owner_user_id"}, {Name: "request_key"}},
		DoUpdates: clause.Assignments(map[string]any{
			"state":       "accepted",
			"result":      nil,
			"status_code": nil,
			"updated_at":  now,
		}),
		Where: clause.Where{Exprs: []clause.Expression{
			clause.Expr{SQL: "viewer_send_receipts.state = 'not-sent' AND viewer_send_receipts.request_hash = excluded.request_hash"},
		}},
	}).Create(&receipt)
	if admitRes.Error != nil {
		return nil, admitRes.Error
	}
	if admitRes.RowsAffected == 0 {
		result, _, err := s.replaySend(r, key, hash)
		return result, err
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	provider := &chatProvider{orm: s.orm, workerKey: workerKey, cookies: cookies, client: &http.Client{Transport: chatWriteTransport, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}}
	var result object
	switch operation {
	case "attitude":
		var event object
		event, err = provider.performAttitude(ctx, a, g, r.PathValue("messageId"), attitude, attitudeType)
		result = object{"ok": true, "attitude": attitude, "type": attitudeType, "event": event}
	case "dm-recall":
		err = provider.performDirectMessageRecall(ctx, r.PathValue("messageId"))
		result = object{"ok": true, "mid": r.PathValue("messageId")}
	case "dm-text", "dm-image", "dm-file", "dm-video":
		var dmMid, dmFID string
		dmMid, dmFID, err = provider.performDirectMessage(ctx, dmUID, txt(r.body["content"]), attachment)
		result = object{"ok": true, "uid": dmUID, "mid": dmMid, "fid": dmFID}
	default:
		var event object
		event, err = provider.perform(ctx, a, g, operation, txt(r.body["content"]), r.PathValue("messageId"), attachment)
		result = object{"ok": true, "event": event}
	}
	state, status := "succeeded", 200
	if err != nil {
		slog.Warn("chat write failed", "accountId", a, "operation", operation, "err", err)
		state, status = "unknown", 500
		result = object{"code": "INTERNAL_ERROR", "error": "Internal server error"}
		r.w.Header().Set("X-Send-State", "unknown")
		var pe *providerError
		if !provider.attempted {
			state = "not-sent"
			result = object{"code": "SEND_NOT_SENT", "error": "Send failed before any provider request"}
			r.w.Header().Set("X-Send-State", "not-sent")
		} else if errors.As(err, &pe) {
			if pe.authExpired {
				state, status = "failed", 400
				result = object{"code": "WEIBO_SESSION_EXPIRED", "error": "Weibo account session expired; please re-login in Admin", "upstreamCode": pe.upstreamCode}
				r.w.Header().Set("X-Send-State", "failed")
			} else if pe.rejected {
				state, status = "failed", 422
				result = object{"code": "WEIBO_UPSTREAM_REJECTED", "error": sanitizeUpstreamMessage(pe.upstreamError), "upstreamCode": pe.upstreamCode}
				r.w.Header().Set("X-Send-State", "failed")
			}
		}
	}
	// Keep successful acceptance and the collector's refresh command together.
	finish, cancelFinish := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancelFinish()
	commitErr := s.txGorm(finish, func(tx *gorm.DB) error {
		commitNow := time.Now().Unix()
		if e := tx.Model(&models.ViewerSendReceipt{}).
			Where("owner_user_id = ? AND request_key = ?", r.owner, key).
			Updates(map[string]any{
				"state":       state,
				"result":      jsonBytes(result),
				"status_code": status,
				"updated_at":  commitNow,
			}).Error; e != nil {
			return e
		}
		if state == "succeeded" && !isDM {
			if e := tx.Model(&models.CrawlCommand{}).
				Where("account_id = ? AND group_id = ? AND kind = 'sync-latest' AND status IN ('pending', 'running') AND expires_at <= ?", a, g, commitNow).
				Updates(map[string]any{
					"status":     "expired",
					"error":      gorm.Expr("CASE WHEN status = 'running' THEN 'command expired before collector completed it' ELSE 'command expired before collector claimed it' END"),
					"updated_at": commitNow,
				}).Error; e != nil {
				return e
			}
			var ownedGroup bool
			var gCount int64
			if e := tx.Table("groups AS g").
				Joins("JOIN accounts AS a ON a.account_id = g.account_id").
				Where("g.account_id = ? AND g.group_id = ? AND a.owner_user_id = ?", a, g, r.owner).
				Count(&gCount).Error; e != nil {
				return e
			}
			ownedGroup = gCount > 0
			if !ownedGroup {
				return nil
			}
			ttl := int64(math.Ceil(viewerRequestTimeout("CRAWL_COMMAND_WAIT_TIMEOUT_MS", 5*time.Second).Seconds()))
			cmd := models.CrawlCommand{
				AccountID:   a,
				GroupID:     g,
				Kind:        "sync-latest",
				Status:      "pending",
				PayloadJSON: `{"count":20}`,
				ExpiresAt:   commitNow + ttl,
				CreatedAt:   commitNow,
				UpdatedAt:   commitNow,
			}
			return tx.Omit("id").Clauses(clause.OnConflict{DoNothing: true}).Create(&cmd).Error
		}
		return nil
	})
	if commitErr != nil {
		return nil, apiError{503, "SEND_RESULT_UNKNOWN", "Send result could not be committed; reconcile before attempting another delivery"}
	}
	if state == "succeeded" && isDM {
		if operation == "dm-recall" {
			s.markDirectMessageRecalledDB(finish, a, r.PathValue("messageId"))
		} else {
			s.persistSentDirectMessage(finish, a, strings.TrimSpace(acctRow.UID), dmUID, txt(result["mid"]), txt(r.body["content"]), txt(result["fid"]), attachment)
		}
	}
	r.status = status
	return result, nil
}
func (s *Server) replaySend(r *request, key, hash string) (any, bool, error) {
	var rec models.ViewerSendReceipt
	err := s.gdb(r.Context()).
		Select("request_hash, state, result, status_code").
		Where("owner_user_id = ? AND request_key = ?", r.owner, key).
		Take(&rec).Error
	if isNotFound(err) {
		return nil, false, nil
	}
	if err != nil {
		return nil, true, err
	}
	if rec.RequestHash != hash {
		return nil, true, apiError{409, "SEND_REQUEST_CONFLICT", "Idempotency key was already used for a different request"}
	}
	if rec.State == "succeeded" || rec.State == "failed" {
		if rec.StatusCode != nil {
			r.status = *rec.StatusCode
		}
		return json.RawMessage(rec.Result), true, nil
	}
	if rec.State == "not-sent" {
		return nil, false, nil
	}
	return nil, true, apiError{503, "SEND_RESULT_UNKNOWN", "Send was accepted; reconcile the saved receipt before attempting another delivery"}
}

func readChatVideo(r *request, requireUID bool) (*chatUpload, string, error) {
	return readChatMultipart(r, true, requireUID)
}

func readChatFile(r *request, requireUID bool) (*chatUpload, string, error) {
	return readChatMultipart(r, false, requireUID)
}

func hasValidVideoMeta(u *chatUpload) bool {
	return !math.IsInf(u.width, 0) && !math.IsInf(u.height, 0) && u.width > 0 && u.height > 0 && u.duration > 0 && u.duration < 300
}

func maxBytesOr(err, fallback error) error {
	var maxErr *http.MaxBytesError
	if errors.As(err, &maxErr) {
		return apiError{413, "FST_REQ_FILE_TOO_LARGE", "request file too large"}
	}
	return fallback
}

func readChatMultipart(r *request, isVideo, requireUID bool) (*chatUpload, string, error) {
	if !strings.HasPrefix(strings.ToLower(r.Header.Get("Content-Type")), "multipart/form-data") {
		return nil, "", apiError{400, "INVALID_CONTENT_TYPE", "Expected multipart/form-data"}
	}
	r.Body = http.MaxBytesReader(r.w, r.Body, 101*1024*1024)
	reader, err := r.MultipartReader()
	if err != nil {
		return nil, "", apiError{400, "INVALID_CONTENT_TYPE", "Expected multipart/form-data"}
	}
	maxParts := 3
	noun := "File"
	if isVideo {
		noun = "Video"
		maxParts = 4
		if requireUID {
			maxParts = 5
		}
	}
	fields := map[string]string{}
	var upload *chatUpload
	var rawFileName string
	for parts := 1; ; parts++ {
		part, e := reader.NextPart()
		if e == io.EOF {
			break
		}
		if e != nil {
			return nil, "", maxBytesOr(e, e)
		}
		if parts > maxParts {
			part.Close()
			return nil, "", apiError{413, "FST_PARTS_LIMIT", "reach parts limit"}
		}
		if part.FileName() == "" {
			b, e := io.ReadAll(io.LimitReader(part, 1025))
			part.Close()
			if e != nil {
				return nil, "", maxBytesOr(e, invalid(noun+" metadata field could not be read"))
			}
			if len(b) > 1024 {
				return nil, "", invalid(noun + " metadata field is too large")
			}
			fields[part.FormName()] = string(b)
			continue
		}
		if upload != nil {
			part.Close()
			return nil, "", apiError{413, "FST_FILES_LIMIT", "reach files limit"}
		}
		if isVideo {
			partType, _, _ := mime.ParseMediaType(part.Header.Get("Content-Type"))
			if part.FormName() != "video" || partType != "video/mp4" || !strings.HasSuffix(strings.ToLower(part.FileName()), ".mp4") {
				part.Close()
				return nil, "", apiError{400, "INVALID_VIDEO", "Weibo chat only supports MP4 video files"}
			}
		} else if part.FormName() != "file" {
			part.Close()
			return nil, "", apiError{400, "NO_FILE", "Expected multipart field named file"}
		}
		data, e := io.ReadAll(io.LimitReader(part, 100*1024*1024+1))
		part.Close()
		if e != nil {
			return nil, "", maxBytesOr(e, e)
		}
		if len(data) > 100*1024*1024 {
			return nil, "", apiError{413, "FST_REQ_FILE_TOO_LARGE", "request file too large"}
		}
		if len(data) == 0 {
			return nil, "", apiError{400, "EMPTY_FILE", noun + " file must not be empty"}
		}
		rawFileName = part.FileName()
		upload = &chatUpload{data: data, video: isVideo, file: !isVideo}
	}
	if upload == nil {
		return nil, "", apiError{400, "NO_FILE", "No " + strings.ToLower(noun) + " file provided"}
	}
	uid := ""
	if requireUID {
		uid = strings.TrimSpace(fields["uid"])
		if !dmNumericUIDPattern.MatchString(uid) {
			return nil, "", invalid("uid must be a numeric Weibo user ID")
		}
	}
	if !isVideo {
		chosenName := strings.TrimSpace(fields["fileName"])
		if chosenName == "" {
			chosenName = rawFileName
		}
		upload.name = sanitizeChatFileName(chosenName)
		return upload, uid, nil
	}
	upload.name = sanitizeChatFileName(rawFileName)
	upload.width, _ = strconv.ParseFloat(fields["width"], 64)
	upload.height, _ = strconv.ParseFloat(fields["height"], 64)
	upload.duration, _ = strconv.ParseFloat(fields["duration"], 64)
	if !hasValidVideoMeta(upload) {
		// ffprobe reads a private seekable file, under the same bounded lifetime as
		// ffmpeg; supplied metadata retains the released fast path.
		dir, e := os.MkdirTemp("", "viewer-video-")
		if e != nil {
			return nil, "", e
		}
		defer os.RemoveAll(dir)
		file := filepath.Join(dir, "video.mp4")
		if e = os.WriteFile(file, upload.data, 0600); e != nil {
			return nil, "", e
		}
		ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
		defer cancel()
		cmd := exec.CommandContext(ctx, "ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", file)
		out := &cappedOutput{limit: 64 * 1024, cancel: cancel}
		cmd.Stdout = out
		cmd.Stderr = io.Discard
		cmd.WaitDelay = time.Second
		if cmd.Run() != nil {
			return nil, "", apiError{400, "INVALID_VIDEO_METADATA", "Could not read MP4 metadata"}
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
	if !hasValidVideoMeta(upload) {
		return nil, "", apiError{400, "INVALID_VIDEO_METADATA", "Video metadata is invalid or duration is at least 5 minutes"}
	}
	return upload, uid, nil
}

var dmNumericUIDPattern = regexp.MustCompile(`^[0-9]{1,32}$`)

func sanitizeChatFileName(raw string) string {
	normalized := strings.ReplaceAll(raw, "\\", "/")
	base := filepath.Base(normalized)
	clean := strings.TrimSpace(strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return -1
		}
		return r
	}, base))
	if clean == "" || clean == "." || clean == ".." {
		return "file"
	}
	runes := []rune(clean)
	if len(runes) > 255 {
		return string(runes[:255])
	}
	return clean
}

type chatProvider struct {
	orm         *gorm.DB
	workerKey   string
	attempted   bool
	cookies     string
	client      *http.Client
	apiBase     string
	webIMBase   string
	videoUpBase string
}

func (p *chatProvider) apiURL(path string) string {
	base := p.apiBase
	if base == "" {
		base = "https://api.weibo.com"
	}
	return base + path
}

func (p *chatProvider) webIMURL(path string) string {
	base := p.webIMBase
	if base == "" {
		base = "https://web.im.weibo.com"
	}
	return base + path
}

func (p *chatProvider) videoUpURL(path string) string {
	base := p.videoUpBase
	if base == "" {
		base = "https://up.video.weibocdn.com"
	}
	return base + path
}

func (p *chatProvider) call(ctx context.Context, target string, body io.Reader, contentType string, headers map[string]string) (any, error) {
	return p.callInternal(ctx, target, body, contentType, headers, true)
}

func (p *chatProvider) callInternal(ctx context.Context, target string, body io.Reader, contentType string, headers map[string]string, trackAttempt bool) (any, error) {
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
	videoUpURL, _ := url.Parse(p.videoUpURL(""))
	isVideoUp := u.Hostname() == videoUpURL.Hostname() && (u.Port() == "" || u.Port() == videoUpURL.Port()) && strings.HasSuffix(u.Path, "/2/multimedia/upload.json")
	cookie := mediaCookies(p.cookies, u)
	if cookie == "" && !isVideoUp {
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
		transport := weiboclient.NewWeiboHTTPTransport()
		transport.TLSClientConfig = &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12, MaxVersion: tls.VersionTLS12}
		defer transport.CloseIdleConnections()
		copy := *p.client
		copy.Transport = transport
		client = &copy
	}
	if trackAttempt && p.orm != nil {
		now := time.Now().Unix()
		hb := models.WorkerHeartbeat{
			WorkerKey:               p.workerKey,
			Owner:                   "external",
			SessionStatus:           "unknown",
			BreakerState:            "closed",
			LastBeatAt:              0,
			RequestsLastMin:         0,
			ExternalRequestsPending: 1,
			CountersJSON:            "{}",
			UpdatedAt:               now,
		}
		if err := p.orm.WithContext(ctx).Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "worker_key"}},
			DoUpdates: clause.Assignments(map[string]any{
				"external_requests_pending": gorm.Expr("worker_heartbeats.external_requests_pending + 1"),
				"updated_at":                gorm.Expr("excluded.updated_at"),
			}),
		}).Create(&hb).Error; err != nil {
			return nil, err
		}
	}
	if trackAttempt {
		p.attempted = true
	}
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
	decodeErr := decoder.Decode(&value)
	var obj map[string]any
	if decodeErr == nil {
		obj, _ = value.(map[string]any)
	}
	var upCode int
	var upMsg string
	if obj != nil {
		upCode = dmAnyInt(obj["error_code"])
		upMsg = txt(obj["error"])
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		authExpired := resp.StatusCode == 401 || isWeiboAuthError(upCode, upMsg)
		rejected := authExpired || upCode != 0 || upMsg != "" || (resp.StatusCode >= 400 && resp.StatusCode < 500)
		return nil, &providerError{
			httpStatus:    resp.StatusCode,
			upstreamCode:  upCode,
			upstreamError: upMsg,
			authExpired:   authExpired,
			rejected:      rejected,
		}
	}
	if decodeErr != nil {
		return nil, errors.New("provider request failed")
	}
	if obj != nil && (obj["error"] != nil || obj["error_code"] != nil) {
		return nil, &providerError{
			httpStatus:    resp.StatusCode,
			upstreamCode:  upCode,
			upstreamError: upMsg,
			authExpired:   isWeiboAuthError(upCode, upMsg),
			rejected:      true,
		}
	}
	return value, nil
}

type providerError struct {
	httpStatus    int
	upstreamCode  int
	upstreamError string
	authExpired   bool
	rejected      bool
}

func (e *providerError) Error() string {
	if e.upstreamError != "" {
		return fmt.Sprintf("provider error (http=%d code=%d): %s", e.httpStatus, e.upstreamCode, e.upstreamError)
	}
	return fmt.Sprintf("provider error (http=%d code=%d)", e.httpStatus, e.upstreamCode)
}

func isWeiboAuthError(code int, msg string) bool {
	switch code {
	case 10006, 21301, 21314, 21315, 21316, 21317, 21319, 21327, 21332:
		return true
	}
	lower := strings.ToLower(msg)
	return strings.Contains(lower, "auth failed") ||
		strings.Contains(lower, "cookie expire") ||
		strings.Contains(lower, "not login") ||
		strings.Contains(lower, "invalid token") ||
		strings.Contains(msg, "未登录") ||
		strings.Contains(msg, "请先登录")
}

func sanitizeUpstreamMessage(msg string) string {
	clean := strings.TrimSpace(strings.Map(func(r rune) rune {
		if r < 0x20 || r == 0x7f {
			return ' '
		}
		return r
	}, msg))
	if clean == "" {
		return "Weibo rejected the request"
	}
	runes := []rune(clean)
	if len(runes) > 160 {
		return string(runes[:160]) + "…"
	}
	return clean
}
func (p *chatProvider) form(ctx context.Context, target string, fields url.Values) (object, error) {
	result, err := p.call(ctx, target, strings.NewReader(strings.ReplaceAll(fields.Encode(), "+", "%20")), "application/x-www-form-urlencoded", nil)
	value, _ := result.(map[string]any)
	return value, err
}

func (p *chatProvider) tryHandshake(ctx context.Context) string {
	handshakeURL := p.webIMURL("/im/handshake")
	u, err := url.Parse(handshakeURL)
	if err != nil || mediaCookies(p.cookies, u) == "" {
		return ""
	}
	handshake, err := p.callInternal(
		ctx,
		handshakeURL,
		strings.NewReader(`[{"id":"1","version":"1.0","minimumVersion":"1.0","channel":"/meta/handshake","supportedConnectionTypes":["long-polling","callback-polling"],"advice":{"timeout":60000,"interval":0}}]`),
		"application/json;charset=UTF-8",
		nil,
		false,
	)
	if err != nil {
		return ""
	}
	items, ok := handshake.([]any)
	if !ok || len(items) == 0 {
		return ""
	}
	first, _ := items[0].(map[string]any)
	if first["successful"] != true {
		return ""
	}
	return txt(first["clientId"])
}

func extractVideoCover(ctx context.Context, videoBytes []byte, duration float64) ([]byte, error) {
	if len(videoBytes) == 0 {
		return nil, errors.New("empty video")
	}
	dir, err := os.MkdirTemp("", "viewer-cover-")
	if err != nil {
		return nil, err
	}
	defer os.RemoveAll(dir)
	inPath := filepath.Join(dir, "video.mp4")
	outPath := filepath.Join(dir, "cover.jpg")
	if err := os.WriteFile(inPath, videoBytes, 0600); err != nil {
		return nil, err
	}
	seekAt := 0.1
	if duration > 0 && !math.IsNaN(duration) && !math.IsInf(duration, 0) {
		seekAt = math.Min(1.0, math.Max(duration/3.0, 0.1))
	}
	ffmpegCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	defer cancel()
	cmd := exec.CommandContext(ffmpegCtx, "ffmpeg", "-y", "-ss", fmt.Sprintf("%.2f", seekAt), "-i", inPath, "-frames:v", "1", "-q:v", "3", outPath)
	cmd.Stdout = io.Discard
	cmd.Stderr = io.Discard
	cmd.WaitDelay = time.Second
	if err := cmd.Run(); err != nil {
		return nil, err
	}
	cover, err := os.ReadFile(outPath)
	if err != nil {
		return nil, err
	}
	if len(cover) == 0 || len(cover) > 5*1024*1024 {
		return nil, errors.New("invalid video cover size")
	}
	return cover, nil
}

func (p *chatProvider) uploadVideoCover(ctx context.Context, recipientID string, isGroup bool, upload *chatUpload) string {
	if coverBytes, err := extractVideoCover(ctx, upload.data, upload.duration); err == nil {
		if cid, cerr := p.upload(ctx, recipientID, isGroup, &chatUpload{data: coverBytes, name: "cover.jpg"}); cerr == nil {
			return cid
		}
	}
	return ""
}

func (p *chatProvider) perform(ctx context.Context, a, g, operation, content, mid string, upload *chatUpload) (object, error) {
	event := object{"type": "group-updated", "accountId": a, "groupId": g, "source": "viewer-send"}
	if operation == "recall" {
		_, err := p.form(ctx, p.apiURL("/webim/groupchat/recall.json"), url.Values{"gid": {g}, "mid": {mid}, "source": {"209678993"}})
		event["source"] = "viewer-recall"
		return event, err
	}
	fid, videoPicFID := "", ""
	if upload != nil {
		var err error
		fid, err = p.upload(ctx, g, true, upload)
		if err != nil {
			return nil, err
		}
		if upload.video {
			videoPicFID = p.uploadVideoCover(ctx, g, true, upload)
		}
	}
	annotations := object{"webchat": 1}
	if clientID := p.tryHandshake(ctx); clientID != "" {
		annotations["clientid"] = clientID
	}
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
			annotations["video_pic_fid"] = videoPicFID
		} else if upload.file {
			fields.Set("content", upload.name)
			fields.Set("media_type", "5")
		}
	}
	fields.Set("annotations", string(jsonBytes(annotations)))
	result, err := p.form(ctx, p.apiURL("/webim/groupchat/send_message.json"), fields)
	if err != nil {
		return nil, err
	}
	if result["mid"] != nil {
		event["newestMessageId"] = fmt.Sprint(result["mid"])
	}
	return event, nil
}

func isTruthyResult(v any) bool {
	switch t := v.(type) {
	case bool:
		return t
	case json.Number:
		return t.String() == "1"
	case float64:
		return t == 1
	case string:
		return t == "1" || strings.EqualFold(t, "true")
	default:
		return false
	}
}

func (p *chatProvider) performAttitude(ctx context.Context, a, g, mid, attitude string, actionType int) (object, error) {
	event := object{"type": "group-updated", "accountId": a, "groupId": g, "source": "viewer-attitude"}
	result, err := p.form(ctx, p.apiURL("/webim/groupchat/attitude.json"), url.Values{
		"gid":      {g},
		"mid":      {mid},
		"attitude": {attitude},
		"type":     {strconv.Itoa(actionType)},
		"source":   {"209678993"},
	})
	if err != nil {
		return nil, err
	}
	if !isTruthyResult(result["result"]) {
		return nil, &providerError{httpStatus: 200, upstreamError: "Weibo rejected the attitude request", rejected: true}
	}
	return event, nil
}

func (p *chatProvider) performDirectMessageRecall(ctx context.Context, mid string) error {
	res, err := p.form(ctx, p.apiURL("/webim/2/direct_messages/recall.json"), url.Values{"id": {mid}, "source": {"209678993"}})
	if err != nil {
		return err
	}
	if rawResult, exists := res["result"]; exists && isExplicitFalse(rawResult) {
		return &providerError{httpStatus: 200, upstreamError: "Weibo rejected the recall request", rejected: true}
	}
	return nil
}

func (p *chatProvider) performDirectMessage(ctx context.Context, uid, content string, upload *chatUpload) (string, string, error) {
	fields := url.Values{
		"uid":        {uid},
		"extensions": {"{}"},
		"source":     {"209678993"},
		"t":          {strconv.FormatInt(time.Now().UnixMilli(), 10)},
	}
	fid := ""
	if upload != nil {
		var err error
		fid, err = p.upload(ctx, uid, false, upload)
		if err != nil {
			return "", "", err
		}
		fields.Set("fids", fid)
		if upload.video {
			fields.Set("text", "分享视频")
			fields.Set("media_type", "10")
			fields.Set("extensions", string(jsonBytes(object{"video_pic_fid": p.uploadVideoCover(ctx, uid, false, upload)})))
		} else if upload.file {
			fields.Set("text", upload.name)
			fields.Set("media_type", "5")
		} else {
			fields.Set("text", "分享图片")
			fields.Set("media_type", "1")
		}
	} else {
		fields.Set("text", content)
		fields.Set("is_encoded", "0")
		fields.Set("decodetime", "1")
	}
	result, err := p.form(ctx, p.apiURL("/webim/2/direct_messages/new.json"), fields)
	if err != nil {
		return "", "", err
	}
	for _, key := range []string{"idstr", "id", "mid"} {
		if val := txt(result[key]); val != "" {
			return val, fid, nil
		}
		if result[key] != nil {
			if s := fmt.Sprint(result[key]); s != "" && s != "<nil>" {
				return s, fid, nil
			}
		}
	}
	return "", fid, nil
}

func md5Hex(b []byte) string { sum := md5.Sum(b); return hex.EncodeToString(sum[:]) }
func (p *chatProvider) upload(ctx context.Context, recipientID string, isGroup bool, u *chatUpload) (string, error) {
	uploadType := 1
	if isGroup {
		uploadType = 3
	}
	checksum := md5Hex(u.data)
	fields := url.Values{"extprops": {string(jsonBytes(object{"uploadType": uploadType, "recipientId": recipientID}))}, "length": {strconv.Itoa(len(u.data))}, "name": {u.name}, "type": {"dm_attachment_pic"}, "md5": {checksum}, "check": {checksum}, "source": {"209678993"}}
	endpoint := p.apiURL("/webim/fileplatform/init.json")
	if u.video {
		endpoint = p.apiURL("/webim/2/multimedia/init.json")
		fields.Set("type", "dm_attachment_video")
		dmVideoProps := object{"togid": 0, "touid": recipientID, "gid": 0}
		if isGroup {
			dmVideoProps = object{"togid": recipientID, "touid": 0, "gid": 0}
		}
		fields.Set("mediaprops", string(jsonBytes(object{"raw_md5": checksum, "video_type": "dm_video", "screenshot": 1, "width": u.width, "height": u.height, "duration": u.duration, "dm_video_props": dmVideoProps})))
	} else if u.file {
		fields.Set("type", "dm_attachment_default")
	}
	init, err := p.form(ctx, endpoint, fields)
	if err != nil {
		return "", err
	}
	token := txt(init["fileToken"])
	if token == "" {
		return "", errors.New("missing file token")
	}
	common := url.Values{"name": {u.name}, "chunk": {"0"}, "chunks": {"1"}, "source": {"209678993"}, "filelength": {""}, "filecheck": {""}, "filetoken": {token}, "startloc": {"0"}, "selectId": {recipientID}, "percent": {""}}
	if !u.video {
		chunkSize := len(u.data)
		if chunkKB := dmAnyInt(init["length"]); chunkKB > 0 {
			chunkSize = chunkKB * 1024
		} else if u.file && len(u.data) > 256*1024 {
			chunkSize = 256 * 1024
		}
		if chunkSize <= 0 {
			chunkSize = len(u.data)
		}
		chunks := max(1, (len(u.data)+chunkSize-1)/chunkSize)
		fid := ""
		for i := 0; i < chunks; i++ {
			start := i * chunkSize
			end := min(len(u.data), start+chunkSize)
			var buffer bytes.Buffer
			writer := multipart.NewWriter(&buffer)
			common.Set("chunk", strconv.Itoa(i))
			common.Set("chunks", strconv.Itoa(chunks))
			common.Set("startloc", strconv.Itoa(start))
			for k, v := range common {
				if err = writer.WriteField(k, v[0]); err != nil {
					return "", err
				}
			}
			file, e := writer.CreateFormFile("file", u.name)
			if e != nil {
				return "", e
			}
			if _, e = file.Write(u.data[start:end]); e != nil {
				return "", e
			}
			writer.Close()
			result, e := p.call(ctx, p.apiURL("/webim/uploadx.json?source=209678993&is_chunk=1"), &buffer, writer.FormDataContentType(), nil)
			if e != nil {
				return "", e
			}
			obj, _ := result.(map[string]any)
			if obj["fid"] != nil {
				fid = fmt.Sprint(obj["fid"])
			}
		}
		if fid == "" {
			return "", errors.New("missing fid")
		}
		return fid, nil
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
		result, e := p.call(ctx, p.videoUpURL("/2/multimedia/upload.json?")+common.Encode(), bytes.NewReader(data), "", map[string]string{"X-Up-Auth": auth})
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
