package exporter

import (
	"archive/zip"
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"gorm.io/gorm"

	"weibogroup/internal/models"
)

const (
	userExportImageConcurrency = 4
	userExportMaxImageBytes    = 20 * 1024 * 1024
	userExportMaxTotalBytes    = 64 * 1024 * 1024
	userExportMaxImageRetries  = 3
	userExportWeiboUserAgent   = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36"
	WeiboAudioFIDMarker        = "__weibo_audio__"
)

// ErrNoMessages is returned when a user export matches zero messages.
var ErrNoMessages = errors.New("NO_MESSAGES")

// UserRequest defines parameters for exporting a single sender's messages and images as a ZIP.
type UserRequest struct {
	OwnerUserID string `json:"ownerUserId"`
	AccountID   string `json:"accountId"`
	GroupID     string `json:"groupId"`
	SenderUID   string `json:"senderUid"`
	SenderName  string `json:"senderName"`
	GroupName   string `json:"groupName"`
	From        string `json:"from"`
	To          string `json:"to"`
	FromTs      *int64 `json:"fromTs"`
	ToTs        *int64 `json:"toTs"`
	Locale      string `json:"locale"`
	TimeZone    string `json:"timeZone"`
	MaxRows     int    `json:"maxRows"`
	Stem        string `json:"stem"`
	OutputPath  string `json:"outputPath"`
}

// UserAssetsSummary summarizes image asset downloads during a user export.
type UserAssetsSummary struct {
	Total      int `json:"total"`
	Downloaded int `json:"downloaded"`
	Failed     int `json:"failed"`
	Skipped    int `json:"skipped"`
}

// UserResponse summarizes a completed user export archive.
type UserResponse struct {
	RowCount  int               `json:"rowCount"`
	Truncated bool              `json:"truncated"`
	Limit     int               `json:"limit"`
	Assets    UserAssetsSummary `json:"assets"`
	Size      int64             `json:"size"`
}

// UserExportMessage represents one message row rendered into user export Markdown.
type UserExportMessage struct {
	MessageID   string  `gorm:"column:message_id"`
	MessageTime *int64  `gorm:"column:message_time"`
	SenderUID   *string `gorm:"column:sender_uid"`
	SenderName  *string `gorm:"column:sender_name"`
	Content     *string `gorm:"column:content"`
	MessageKind *string `gorm:"column:message_kind"`
	IsRecalled  int     `gorm:"column:is_recalled"`
	Quote       []byte  `gorm:"column:quote"`
}

// StoredCookie represents a serialized Weibo cookie entry from accounts.cookies_json.
type StoredCookie struct {
	Name    string  `json:"name"`
	Value   string  `json:"value"`
	Domain  string  `json:"domain"`
	Expires float64 `json:"expires"`
}

// ClassifiedAsset holds normalized asset routing metadata for Markdown export.
type ClassifiedAsset struct {
	Asset    models.MessageAsset
	Kind     string // "image" | "video" | "audio" | "file" | "other"
	FetchURL string
}

// ResolvedAsset holds the rendered archive state for one message attachment.
type ResolvedAsset struct {
	AssetType string
	AssetKey  string
	Title     string
	URL       string
	ZipPath   string
	Status    string // "ok" | "failed" | "skipped" | "non-image"
	Reason    string
}

type object = map[string]any

var (
	unsafeZipSegment     = regexp.MustCompile(`[^a-zA-Z0-9_-]`)
	imageExtPattern      = regexp.MustCompile(`(?i)\.(gif|png|jpe?g|webp|bmp|avif)(?:[?#].*)?$`)
	videoExtPattern      = regexp.MustCompile(`(?i)\.(mp4|mov|avi|mkv|webm|flv|m4v)$`)
	audioExtPattern      = regexp.MustCompile(`(?i)\.(mp3|aac|wav|m4a|ogg|oga|opus|amr|3gp)$`)
	urlExtPattern        = regexp.MustCompile(`\.([a-zA-Z0-9]{2,5})(?:[?#].*)?$`)
	quoteSenderPattern   = regexp.MustCompile(`^@([^:：]{1,80})[:：]`)
	mdBacktickRunPattern = regexp.MustCompile("`+")
	mdInlineEscape       = strings.NewReplacer(
		`\`, `\\`, "`", "\\`", `*`, `\*`, `_`, `\_`, `[`, `\[`, `]`, `\]`,
		`{`, `\{`, `}`, `\}`, `(`, `\(`, `)`, `\)`, `#`, `\#`, `+`, `\+`,
		`-`, `\-`, `.`, `\.`, `!`, `\!`, `|`, `\|`, `>`, `\>`,
	)
)

func strVal(v any) string { s, _ := v.(string); return s }
func objVal(v any) object { o, _ := v.(map[string]any); return o }
func firstNonEmpty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

func parseLegacyQuote(content string, depth int) object {
	const sep = "」\n- - - - - - - - - - - - - - -\n"
	if depth >= 10 || !strings.HasPrefix(content, "「") {
		return nil
	}
	end := strings.LastIndex(content, sep)
	if end < len("「") {
		return nil
	}
	quoted := content[len("「"):end]
	var sender any
	if m := quoteSenderPattern.FindStringSubmatch(quoted); m != nil {
		sender = m[1]
		quoted = quoted[len(m[0]):]
	}
	nested := parseLegacyQuote(quoted, depth+1)
	if nested == nil && quoted != "" {
		nested = object{"text": quoted, "sender": nil, "nested": nil}
	}
	return object{"sender": sender, "quotedContent": quoted, "text": content[end+len(sep):], "nested": nested}
}

// ClassifyAsset determines the attachment category and fetch URL for a message asset.
func ClassifyAsset(asset models.MessageAsset) ClassifiedAsset {
	urlVal := strings.TrimSpace(derefStr(asset.URL))
	titleVal := derefStr(asset.Title)
	name := titleVal
	if name == "" {
		name = asset.AssetKey
	}
	if asset.AssetType == "image" || (asset.AssetType != "fid" && urlVal != "" && imageExtPattern.MatchString(urlVal)) {
		return ClassifiedAsset{Asset: asset, Kind: "image", FetchURL: urlVal}
	}
	if asset.AssetType == "fid" {
		if titleVal == WeiboAudioFIDMarker || audioExtPattern.MatchString(name) {
			return ClassifiedAsset{Asset: asset, Kind: "audio"}
		}
		if videoExtPattern.MatchString(name) {
			return ClassifiedAsset{Asset: asset, Kind: "video"}
		}
		if imageExtPattern.MatchString(name) {
			return ClassifiedAsset{
				Asset:    asset,
				Kind:     "image",
				FetchURL: "https://upload.api.weibo.com/2/mss/msget?fid=" + url.QueryEscape(asset.AssetKey) + "&source=209678993",
			}
		}
		return ClassifiedAsset{Asset: asset, Kind: "file"}
	}
	if asset.AssetType == "audio" {
		return ClassifiedAsset{Asset: asset, Kind: "audio", FetchURL: urlVal}
	}
	if asset.AssetType == "video" || (urlVal != "" && videoExtPattern.MatchString(urlVal)) {
		return ClassifiedAsset{Asset: asset, Kind: "video", FetchURL: urlVal}
	}
	if asset.AssetType == "file" {
		return ClassifiedAsset{Asset: asset, Kind: "file", FetchURL: urlVal}
	}
	return ClassifiedAsset{Asset: asset, Kind: "other"}
}

func extractQuoteNode(rawQuote []byte, content string) object {
	var q object
	if len(rawQuote) > 0 {
		_ = json.Unmarshal(rawQuote, &q)
	}
	if q == nil {
		q = parseLegacyQuote(content, 0)
	}
	return q
}

func collectQuoteMsgIDs(node object, out map[string]bool) {
	for depth := 0; node != nil && depth <= 10; depth++ {
		if strVal(node["sender"]) == "" {
			if qid := strings.TrimSpace(strVal(node["messageId"])); qid != "" {
				out[qid] = true
			}
		}
		node = objVal(node["nested"])
	}
}

type userExportStrings struct {
	markdownTitle   string
	senderLabel     string
	accountLabel    string
	groupLabel      string
	rangeLabel      string
	rangeAll        string
	countLabel      string
	assetCountLabel string
	failedAssetFmt  string
	truncatedNotice string
	unknownSender   string
	unknownTime     string
	imageAlt        string
	imageFailed     string
	imageSkipped    string
	videoAttachment string
	audioAttachment string
	fileAttachment  string
	recalled        string
	noTextContent   string
}

func getUserExportStrings(locale string) userExportStrings {
	if strings.HasPrefix(strings.ToLower(locale), "en") {
		return userExportStrings{
			markdownTitle:   "Messages by %s",
			senderLabel:     "Sender",
			accountLabel:    "Account",
			groupLabel:      "Group",
			rangeLabel:      "Date range",
			rangeAll:        "All time",
			countLabel:      "Messages",
			assetCountLabel: "Images",
			failedAssetFmt:  "%d failed to download",
			truncatedNotice: "Result exceeded the row limit; only the leading messages are included.",
			unknownSender:   "Unknown sender",
			unknownTime:     "Unknown time",
			imageAlt:        "Image",
			imageFailed:     "Image download failed",
			imageSkipped:    "Image skipped",
			videoAttachment: "Video",
			audioAttachment: "Audio",
			fileAttachment:  "File",
			recalled:        "This message was recalled",
			noTextContent:   "(no text content)",
		}
	}
	return userExportStrings{
		markdownTitle:   "%s 的发言记录",
		senderLabel:     "发送者",
		accountLabel:    "账号",
		groupLabel:      "群组",
		rangeLabel:      "日期范围",
		rangeAll:        "全部",
		countLabel:      "消息数",
		assetCountLabel: "图片数",
		failedAssetFmt:  "%d 张下载失败",
		truncatedNotice: "结果超出上限，仅包含前一部分消息。",
		unknownSender:   "未知用户",
		unknownTime:     "时间未知",
		imageAlt:        "图片",
		imageFailed:     "图片下载失败",
		imageSkipped:    "图片已跳过",
		videoAttachment: "视频",
		audioAttachment: "语音",
		fileAttachment:  "文件",
		recalled:        "该消息已被撤回",
		noTextContent:   "（无文本内容）",
	}
}

// IsWeiboAssetHost reports whether host is an allowed Weibo media origin.
func IsWeiboAssetHost(host string) bool {
	h := strings.ToLower(host)
	return h == "upload.api.weibo.com" ||
		strings.HasSuffix(h, ".sinaimg.cn") ||
		strings.HasSuffix(h, ".weibo.com") ||
		h == "video.weibocdn.com" ||
		strings.HasSuffix(h, ".video.weibocdn.com")
}

func requiresWeiboCookie(u *url.URL) bool {
	h := strings.ToLower(u.Hostname())
	return h == "upload.api.weibo.com" || strings.HasSuffix(h, ".weibo.com")
}

func normalizeMediaCacheKey(rawURL string) string {
	u, err := url.Parse(rawURL)
	if err == nil && strings.HasSuffix(strings.ToLower(u.Hostname()), ".sinaimg.cn") {
		return "media:" + u.Scheme + "://" + u.Hostname() + u.Path
	}
	return "media:" + rawURL
}

// BuildCookieHeader builds a Cookie header for target from stored cookies.
func BuildCookieHeader(cookies []StoredCookie, target *url.URL) string {
	now := float64(time.Now().Unix())
	host := strings.ToLower(target.Hostname())
	var parts []string
	for _, c := range cookies {
		if c.Name == "" {
			continue
		}
		if c.Expires > 0 && c.Expires < now {
			continue
		}
		domain := strings.ToLower(strings.TrimPrefix(c.Domain, "."))
		if domain != "" && (host == domain || strings.HasSuffix(host, "."+domain)) {
			parts = append(parts, c.Name+"="+c.Value)
		}
	}
	return strings.Join(parts, "; ")
}

func safeAssetExtension(ct, rawURL string) string {
	base := strings.ToLower(strings.TrimSpace(strings.SplitN(ct, ";", 2)[0]))
	switch base {
	case "image/jpeg", "image/jpg":
		return ".jpg"
	case "image/png":
		return ".png"
	case "image/gif":
		return ".gif"
	case "image/webp":
		return ".webp"
	case "image/bmp":
		return ".bmp"
	case "image/avif":
		return ".avif"
	}
	if m := urlExtPattern.FindStringSubmatch(rawURL); len(m) == 2 {
		return "." + strings.ToLower(m[1])
	}
	return ".jpg"
}

func retryableAssetStatus(status int) bool {
	return status == 408 || status == 425 || status == 429 || status >= 500
}

func markdownLiteral(text string) string {
	maxBackticks := 0
	for _, m := range mdBacktickRunPattern.FindAllString(text, -1) {
		if len(m) > maxBackticks {
			maxBackticks = len(m)
		}
	}
	fence := strings.Repeat("`", max(3, maxBackticks+1))
	return fence + "\n" + text + "\n" + fence
}

func markdownLiteralInline(text string) string {
	return mdInlineEscape.Replace(strings.ReplaceAll(text, "\u00a0", " "))
}

func quoteSenderLabel(sender string) string {
	if strings.HasPrefix(sender, "@") {
		return sender
	}
	return "@" + sender
}

func quoteSourceToMarkdown(node object, quoteMsgSender map[string]string, unknownSender string) string {
	var lines []string
	for depth := 0; node != nil && depth <= 3; depth++ {
		nested := objVal(node["nested"])
		var sourceText string
		if nested != nil && nested["text"] != nil {
			sourceText = strVal(nested["text"])
		} else {
			sourceText = strVal(node["quotedContent"])
		}
		if sourceText != "" {
			sender := strVal(node["sender"])
			if sender == "" {
				if qid := strings.TrimSpace(strVal(node["messageId"])); qid != "" {
					sender = quoteMsgSender[qid]
				}
			}
			if sender == "" {
				sender = firstNonEmpty(strVal(node["senderUid"]), strVal(nested["sender"]), strVal(nested["senderUid"]), unknownSender)
			}
			prefix := strings.Repeat(">", depth+1)
			sourceLines := strings.Split(sourceText, "\n")
			lines = append(lines, fmt.Sprintf("%s %s：%s", prefix, quoteSenderLabel(sender), markdownLiteralInline(sourceLines[0])))
			for _, cont := range sourceLines[1:] {
				lines = append(lines, fmt.Sprintf("%s %s", prefix, markdownLiteralInline(cont)))
			}
		}
		node = nested
	}
	return strings.Join(lines, "\n")
}

// ExportUser writes a user Markdown + images ZIP archive to req.OutputPath.
func ExportUser(ctx context.Context, gdb *gorm.DB, req UserRequest) (UserResponse, error) {
	if gdb == nil {
		return UserResponse{}, errors.New("database is not initialized")
	}
	if strings.TrimSpace(req.OwnerUserID) == "" || strings.TrimSpace(req.AccountID) == "" || strings.TrimSpace(req.GroupID) == "" || strings.TrimSpace(req.SenderUID) == "" {
		return UserResponse{}, errors.New("ownerUserId, accountId, groupId, and senderUid are required")
	}
	if strings.TrimSpace(req.OutputPath) == "" {
		return UserResponse{}, errors.New("outputPath is required")
	}
	outPath := filepath.Clean(req.OutputPath)
	limit := req.MaxRows
	if limit <= 0 || limit > DefaultMaxRows {
		limit = DefaultMaxRows
	}
	zone := resolveExportZone(req.TimeZone)

	// 1. Verify account ownership and fetch cookies
	var acct models.Account
	if err := gdb.WithContext(ctx).Model(&models.Account{}).
		Where("account_id = ? AND owner_user_id = ?", req.AccountID, req.OwnerUserID).
		Take(&acct).Error; err != nil {
		return UserResponse{}, errors.New("account not found")
	}
	var cookies []StoredCookie
	if acct.CookiesJSON != nil && strings.TrimSpace(*acct.CookiesJSON) != "" {
		_ = json.Unmarshal([]byte(*acct.CookiesJSON), &cookies)
	}

	// 2. Query user messages chronologically via GORM (matching listUserMessagesForExport)
	q := gdb.WithContext(ctx).Table("messages AS m").
		Select("m.message_id, m.message_time, m.sender_uid, coalesce(nullif(m.sender_name, ''), nullif(u.screen_name, '')) AS sender_name, m.content, m.message_kind, m.is_recalled, m.quote").
		Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
		Where("m.account_id = ? AND m.group_id = ? AND m.sender_uid = ? AND m.is_system = 0 AND m.is_deleted = 0", req.AccountID, req.GroupID, req.SenderUID).
		Where("m.content IS NULL OR NOT (m.content ~ '^.{1,160} 加入了群$' OR m.content ~ '^.{1,160} (退出|离开|移出)了群$' OR m.content ~ '^.{1,160} 被管理员禁言[0-9]+(分钟|小时)$' OR m.content ~ '^群主 .+(开启|关闭)了全员禁言$' OR m.content LIKE '%群聊是网络公共空间%')")
	if req.FromTs != nil {
		q = q.Where("m.message_time >= ?", *req.FromTs)
	}
	if req.ToTs != nil {
		q = q.Where("m.message_time <= ?", *req.ToTs)
	}
	q = q.Order("coalesce(m.message_time, 0) ASC, " + models.MessageIDOrder + " ASC, m.message_id ASC, m.account_id ASC, m.group_id ASC").
		Limit(limit + 1)

	var filtered []UserExportMessage
	if err := q.Scan(&filtered).Error; err != nil {
		return UserResponse{}, err
	}
	truncated := len(filtered) > limit
	if truncated {
		filtered = filtered[:limit]
	}

	// 3. Resolve missing quote sender names across all nested quote levels in chunks of 500
	missingQuoteMsgIDs := map[string]bool{}
	msgIDs := make([]string, len(filtered))
	for i, m := range filtered {
		msgIDs[i] = m.MessageID
		if node := extractQuoteNode(m.Quote, derefStr(m.Content)); node != nil {
			collectQuoteMsgIDs(node, missingQuoteMsgIDs)
		}
	}
	quoteMsgSender := map[string]string{}
	if len(missingQuoteMsgIDs) > 0 {
		ids := mapKeys(missingQuoteMsgIDs)
		for i := 0; i < len(ids); i += 500 {
			chunk := ids[i:min(i+500, len(ids))]
			var rows []struct {
				MessageID  string  `gorm:"column:message_id"`
				SenderName *string `gorm:"column:sender_name"`
			}
			_ = gdb.WithContext(ctx).Table("messages AS m").
				Select("m.message_id, coalesce(nullif(m.sender_name, ''), nullif(u.screen_name, ''), m.sender_uid) AS sender_name").
				Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
				Where("m.account_id = ? AND m.group_id = ? AND m.message_id IN ?", req.AccountID, req.GroupID, chunk).
				Scan(&rows).Error
			for _, r := range rows {
				if name := derefStr(r.SenderName); name != "" {
					quoteMsgSender[r.MessageID] = name
				}
			}
		}
	}

	// 4. Load message_assets in chunks of 500 via GORM
	assetsByMsg := map[string][]models.MessageAsset{}
	for i := 0; i < len(msgIDs); i += 500 {
		chunk := msgIDs[i:min(i+500, len(msgIDs))]
		var list []models.MessageAsset
		if err := gdb.WithContext(ctx).Model(&models.MessageAsset{}).
			Where("account_id = ? AND group_id = ? AND message_id IN ?", req.AccountID, req.GroupID, chunk).
			Order("id ASC").
			Find(&list).Error; err != nil {
			return UserResponse{}, err
		}
		for _, a := range list {
			assetsByMsg[a.MessageID] = append(assetsByMsg[a.MessageID], a)
		}
	}

	// 5. Open output ZIP on disk and stream fetched images directly into it
	if err := os.MkdirAll(filepath.Dir(outPath), 0755); err != nil {
		return UserResponse{}, err
	}
	tmpPath := outPath + ".tmp"
	f, err := os.OpenFile(tmpPath, os.O_CREATE|os.O_WRONLY|os.O_TRUNC, 0600)
	if err != nil {
		return UserResponse{}, err
	}
	cleanup := true
	defer func() {
		_ = f.Close()
		if cleanup {
			_ = os.Remove(tmpPath)
		}
	}()
	zw := zip.NewWriter(f)
	var zipMu sync.Mutex

	type imageTask struct {
		msgID    string
		idx      int
		assetIdx int
		url      string
	}
	resolvedByMsg := make(map[string][]ResolvedAsset, len(filtered))
	var imageTasks []imageTask
	for _, m := range filtered {
		assets := assetsByMsg[m.MessageID]
		if len(assets) == 0 {
			continue
		}
		resList := make([]ResolvedAsset, len(assets))
		imgSeq := 0
		seenKeys := map[string]bool{}
		for i, a := range assets {
			c := ClassifyAsset(a)
			fetchOrURL := c.FetchURL
			if fetchOrURL == "" {
				fetchOrURL = strings.TrimSpace(derefStr(a.URL))
			}
			resList[i] = ResolvedAsset{
				AssetType: c.Kind,
				AssetKey:  a.AssetKey,
				Title:     derefStr(a.Title),
				URL:       fetchOrURL,
				Status:    "non-image",
			}
			if c.Kind == "image" && c.FetchURL != "" {
				dedupKey := a.AssetType + ":" + a.AssetKey
				if seenKeys[dedupKey] {
					continue
				}
				seenKeys[dedupKey] = true
				imgSeq++
				resList[i].Status = "failed"
				imageTasks = append(imageTasks, imageTask{
					msgID:    m.MessageID,
					idx:      imgSeq,
					assetIdx: i,
					url:      c.FetchURL,
				})
			}
		}
		resolvedByMsg[m.MessageID] = resList
	}

	var totalBytes atomic.Int64
	var downloadedCount, failedCount, skippedCount atomic.Int32
	httpClient := &http.Client{
		Timeout: 30 * time.Second,
		CheckRedirect: func(r *http.Request, via []*http.Request) error {
			if len(via) >= 3 || !IsWeiboAssetHost(r.URL.Hostname()) {
				return http.ErrUseLastResponse
			}
			return nil
		},
	}

	taskCh := make(chan imageTask)
	var wg sync.WaitGroup
	workers := min(userExportImageConcurrency, max(1, len(imageTasks)))
	if len(imageTasks) > 0 {
		for i := 0; i < workers; i++ {
			wg.Add(1)
			go func() {
				defer wg.Done()
				for task := range taskCh {
					if ctx.Err() != nil {
						return
					}
					if totalBytes.Load() >= userExportMaxTotalBytes {
						skippedCount.Add(1)
						zipMu.Lock()
						resolvedByMsg[task.msgID][task.assetIdx].Status = "skipped"
						resolvedByMsg[task.msgID][task.assetIdx].Reason = "image budget exceeded"
						zipMu.Unlock()
						continue
					}
					data, ct, fetchErr := fetchWeiboImage(ctx, gdb, httpClient, cookies, task.url)
					if fetchErr != nil || len(data) == 0 {
						failedCount.Add(1)
						if fetchErr != nil {
							zipMu.Lock()
							resolvedByMsg[task.msgID][task.assetIdx].Reason = fetchErr.Error()
							zipMu.Unlock()
						}
						continue
					}
					if totalBytes.Add(int64(len(data))) > userExportMaxTotalBytes {
						totalBytes.Add(-int64(len(data)))
						skippedCount.Add(1)
						zipMu.Lock()
						resolvedByMsg[task.msgID][task.assetIdx].Status = "skipped"
						resolvedByMsg[task.msgID][task.assetIdx].Reason = "image budget exceeded"
						zipMu.Unlock()
						continue
					}
					safeID := unsafeZipSegment.ReplaceAllString(task.msgID, "_")
					relPath := fmt.Sprintf("assets/%s-%d%s", safeID, task.idx, safeAssetExtension(ct, task.url))
					zipMu.Lock()
					zf, zerr := zw.Create(relPath)
					if zerr == nil {
						_, zerr = zf.Write(data)
					}
					if zerr == nil {
						resolvedByMsg[task.msgID][task.assetIdx].Status = "ok"
						resolvedByMsg[task.msgID][task.assetIdx].ZipPath = relPath
						downloadedCount.Add(1)
					} else {
						failedCount.Add(1)
						resolvedByMsg[task.msgID][task.assetIdx].Reason = zerr.Error()
					}
					zipMu.Unlock()
				}
			}()
		}
	sendLoop:
		for _, t := range imageTasks {
			select {
			case <-ctx.Done():
				break sendLoop
			case taskCh <- t:
			}
		}
		close(taskCh)
		wg.Wait()
	}
	if ctx.Err() != nil {
		return UserResponse{}, ctx.Err()
	}

	// 6. Resolve display labels and stream Markdown directly into ZIP
	senderDisplay := strings.TrimSpace(req.SenderName)
	for _, m := range filtered {
		if senderDisplay != "" {
			break
		}
		senderDisplay = strings.TrimSpace(derefStr(m.SenderName))
	}
	if senderDisplay == "" {
		var uRow models.User
		if gdb.WithContext(ctx).Model(&models.User{}).
			Where("account_id = ? AND uid = ?", req.AccountID, req.SenderUID).
			Take(&uRow).Error == nil && strings.TrimSpace(uRow.ScreenName) != "" {
			senderDisplay = strings.TrimSpace(uRow.ScreenName)
		}
	}
	if senderDisplay == "" {
		var up models.UserProfile
		if gdb.WithContext(ctx).Model(&models.UserProfile{}).
			Where("uid = ?", req.SenderUID).
			Take(&up).Error == nil && strings.TrimSpace(derefStr(up.ScreenName)) != "" {
			senderDisplay = strings.TrimSpace(derefStr(up.ScreenName))
		}
	}
	if senderDisplay == "" {
		senderDisplay = req.SenderUID
	}
	accountLabel := firstNonEmpty(strings.TrimSpace(derefStr(acct.ScreenName)), strings.TrimSpace(derefStr(acct.Label)), req.AccountID)
	groupDisplay := firstNonEmpty(strings.TrimSpace(req.GroupName), req.GroupID)

	stem := strings.TrimSpace(req.Stem)
	if stem == "" {
		stem = "user-export"
	}
	mdFile, err := zw.Create(stem + ".md")
	if err != nil {
		return UserResponse{}, err
	}
	bw := bufio.NewWriterSize(mdFile, 64*1024)
	if err := WriteUserMarkdownTo(
		bw,
		req,
		senderDisplay,
		accountLabel,
		groupDisplay,
		filtered,
		resolvedByMsg,
		quoteMsgSender,
		truncated,
		int(downloadedCount.Load()),
		int(failedCount.Load()),
		zone,
	); err != nil {
		return UserResponse{}, err
	}
	if err := bw.Flush(); err != nil {
		return UserResponse{}, err
	}
	if err := zw.Close(); err != nil {
		return UserResponse{}, err
	}
	if err := f.Close(); err != nil {
		return UserResponse{}, err
	}
	st, err := os.Stat(tmpPath)
	if err != nil {
		return UserResponse{}, err
	}
	if err := os.Rename(tmpPath, outPath); err != nil {
		return UserResponse{}, err
	}
	cleanup = false

	return UserResponse{
		RowCount:  len(filtered),
		Truncated: truncated,
		Limit:     limit,
		Assets: UserAssetsSummary{
			Total:      len(imageTasks),
			Downloaded: int(downloadedCount.Load()),
			Failed:     int(failedCount.Load()),
			Skipped:    int(skippedCount.Load()),
		},
		Size: st.Size(),
	}, nil
}

// WriteUserMarkdownTo renders user export Markdown into w.
func WriteUserMarkdownTo(
	w io.Writer,
	req UserRequest,
	senderDisplay, accountLabel, groupDisplay string,
	msgs []UserExportMessage,
	resolvedByMsg map[string][]ResolvedAsset,
	quoteMsgSender map[string]string,
	truncated bool,
	assetCount, failedCount int,
	zone *time.Location,
) error {
	s := getUserExportStrings(req.Locale)
	rangeText := s.rangeAll
	if req.From != "" || req.To != "" {
		fromLabel := firstNonEmpty(req.From, "…")
		toLabel := firstNonEmpty(req.To, "…")
		rangeText = fromLabel + " ~ " + toLabel
	}
	if _, err := fmt.Fprintf(w, "# %s\n\n", fmt.Sprintf(s.markdownTitle, senderDisplay)); err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "- %s: %s (UID: %s)\n", s.senderLabel, senderDisplay, req.SenderUID); err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "- %s: %s\n", s.accountLabel, accountLabel); err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "- %s: %s\n", s.groupLabel, groupDisplay); err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "- %s: %s\n", s.rangeLabel, rangeText); err != nil {
		return err
	}
	if _, err := fmt.Fprintf(w, "- %s: %d\n", s.countLabel, len(msgs)); err != nil {
		return err
	}
	if assetCount > 0 {
		line := fmt.Sprintf("- %s: %d", s.assetCountLabel, assetCount)
		if failedCount > 0 {
			line += " (" + fmt.Sprintf(s.failedAssetFmt, failedCount) + ")"
		}
		if _, err := fmt.Fprintln(w, line); err != nil {
			return err
		}
	}
	if truncated {
		if _, err := fmt.Fprintf(w, "- *%s*\n", s.truncatedNotice); err != nil {
			return err
		}
	}
	if _, err := fmt.Fprintln(w); err != nil {
		return err
	}

	currentDay := ""
	for _, m := range msgs {
		timeStr := s.unknownTime
		day := s.unknownTime
		if m.MessageTime != nil {
			timeStr = formatExportTime(m.MessageTime, zone)
			if len(timeStr) >= 10 {
				day = timeStr[:10]
			}
		}
		if day != currentDay {
			currentDay = day
			if _, err := fmt.Fprintf(w, "## %s\n\n", day); err != nil {
				return err
			}
		}

		var parts []string
		rawContent := derefStr(m.Content)
		node := extractQuoteNode(m.Quote, rawContent)
		if quotedSource := quoteSourceToMarkdown(node, quoteMsgSender, s.unknownSender); quotedSource != "" {
			parts = append(parts, quotedSource)
		}
		bodyText := rawContent
		if node != nil && node["text"] != nil {
			bodyText = strVal(node["text"])
		}
		if trimmed := strings.TrimSpace(bodyText); trimmed != "" {
			parts = append(parts, markdownLiteral(trimmed))
		}
		for idx, a := range resolvedByMsg[m.MessageID] {
			assetIndex := idx + 1
			switch a.AssetType {
			case "image":
				if a.ZipPath != "" {
					parts = append(parts, fmt.Sprintf("![%s %s-%d](%s)", s.imageAlt, m.MessageID, assetIndex, a.ZipPath))
				} else {
					target := firstNonEmpty(a.URL, a.AssetKey)
					prefix := s.imageFailed
					if a.Status == "skipped" {
						prefix = s.imageSkipped
					}
					if a.Reason != "" {
						parts = append(parts, fmt.Sprintf("[%s: %s](%s)", prefix, a.Reason, target))
					} else {
						parts = append(parts, fmt.Sprintf("[%s](%s)", prefix, target))
					}
				}
			case "video":
				if a.URL != "" {
					parts = append(parts, fmt.Sprintf("[%s](%s)", s.videoAttachment, a.URL))
				} else {
					parts = append(parts, s.videoAttachment)
				}
			case "audio":
				if a.URL != "" {
					parts = append(parts, fmt.Sprintf("[%s](%s)", s.audioAttachment, a.URL))
				} else {
					parts = append(parts, s.audioAttachment)
				}
			case "file":
				label := firstNonEmpty(a.Title, a.AssetKey)
				if a.URL != "" {
					parts = append(parts, fmt.Sprintf("[%s: %s](%s)", s.fileAttachment, label, a.URL))
				} else {
					parts = append(parts, fmt.Sprintf("%s: %s", s.fileAttachment, label))
				}
			}
		}
		if m.IsRecalled != 0 {
			parts = append(parts, "*"+s.recalled+"*")
		}
		body := strings.Join(parts, "\n\n")
		if body == "" {
			body = "*" + s.noTextContent + "*"
		}
		if _, err := fmt.Fprintf(w, "#### %s · `%s`\n\n%s\n\n", timeStr, m.MessageID, body); err != nil {
			return err
		}
	}
	return nil
}

func fetchWeiboImage(ctx context.Context, gdb *gorm.DB, client *http.Client, cookies []StoredCookie, rawURL string) ([]byte, string, error) {
	parsed, err := url.Parse(rawURL)
	if err != nil {
		return nil, "", err
	}
	if parsed.Scheme == "http" && IsWeiboAssetHost(parsed.Hostname()) {
		parsed.Scheme = "https"
	}
	if parsed.Scheme != "https" || parsed.Port() != "" || parsed.User != nil || !IsWeiboAssetHost(parsed.Hostname()) {
		return nil, "", errors.New("asset URL not allowed")
	}

	// L1/L2: Check PostgreSQL proxy_cache first via GORM
	cacheKey := normalizeMediaCacheKey(parsed.String())
	var cached models.ProxyCache
	res := gdb.WithContext(ctx).Model(&models.ProxyCache{}).
		Where("cache_key = ? AND (expires_at IS NULL OR expires_at > ?)", cacheKey, time.Now().Unix()).
		Limit(1).
		Find(&cached)
	if res.Error == nil && res.RowsAffected > 0 && len(cached.Data) > 0 && len(cached.Data) <= userExportMaxImageBytes {
		return cached.Data, cached.ContentType, nil
	}

	var lastErr error
	for attempt := 1; attempt <= userExportMaxImageRetries; attempt++ {
		if ctx.Err() != nil {
			return nil, "", ctx.Err()
		}
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, parsed.String(), nil)
		if err != nil {
			return nil, "", err
		}
		req.Header.Set("User-Agent", userExportWeiboUserAgent)
		req.Header.Set("Referer", "https://api.weibo.com/chat/")
		if requiresWeiboCookie(parsed) {
			if hdr := BuildCookieHeader(cookies, parsed); hdr != "" {
				req.Header.Set("Cookie", hdr)
			}
		}
		retry := true
		resp, err := client.Do(req)
		if err != nil {
			lastErr = err
		} else {
			ct := resp.Header.Get("Content-Type")
			data, readErr := io.ReadAll(io.LimitReader(resp.Body, userExportMaxImageBytes+1))
			resp.Body.Close()
			if (resp.StatusCode == http.StatusOK || resp.StatusCode == http.StatusPartialContent) && readErr == nil && len(data) > 0 && len(data) <= userExportMaxImageBytes && strings.HasPrefix(strings.ToLower(strings.TrimSpace(ct)), "image/") {
				return data, ct, nil
			}
			if len(data) > userExportMaxImageBytes {
				return nil, "", errors.New("asset too large")
			}
			lastErr = fmt.Errorf("HTTP %d", resp.StatusCode)
			if !retryableAssetStatus(resp.StatusCode) {
				retry = false
			}
		}
		if !retry || attempt >= userExportMaxImageRetries {
			break
		}
		timer := time.NewTimer(time.Duration(200*attempt) * time.Millisecond)
		select {
		case <-ctx.Done():
			timer.Stop()
			return nil, "", ctx.Err()
		case <-timer.C:
		}
	}
	return nil, "", lastErr
}

func mapKeys(m map[string]bool) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	return out
}
