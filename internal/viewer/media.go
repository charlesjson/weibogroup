package viewer

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/base64"
	"errors"
	"github.com/redis/go-redis/v9"
	"golang.org/x/sync/singleflight"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"io"
	"log"
	"net/http"
	"net/url"
	"os/exec"
	"regexp"
	"strings"
	"time"
	"weibogroup/internal/models"
	"weibogroup/internal/weiboclient"
	"weibogroup/internal/workerconfig"
)

const maxAssetBytes = 200 * 1024 * 1024
const maxAMRBytes = 16 * 1024 * 1024
const maxMP3Bytes = 32 * 1024 * 1024

type mediaReply struct {
	status  int
	headers map[string]string
	body    []byte
}
type mediaProxy struct {
	cache                      *redis.Client
	lease                      *sql.DB
	leaseConn                  *sql.Conn
	leaseOrm                   *gorm.DB
	generationKey, generation  string
	cacheTimeout               time.Duration
	emojiFlight                singleflight.Group
	client                     *http.Client
	fetchSlots, transcodeSlots chan struct{}
	videoSlots                 chan struct{}
	transcodeTimeout           time.Duration
	ffmpeg                     string
	stopPrune                  context.CancelFunc
	pruneDone                  chan struct{}
}

func newMediaProxy() *mediaProxy {
	return &mediaProxy{client: &http.Client{Transport: weiboclient.NewWeiboHTTPTransport(), Timeout: 60 * time.Second, CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse }}, fetchSlots: make(chan struct{}, 10), transcodeSlots: make(chan struct{}, 2), transcodeTimeout: 30 * time.Second, ffmpeg: "ffmpeg", videoSlots: make(chan struct{}, 4)}
}
func allowedMediaHost(host string) bool {
	return host == "upload.api.weibo.com" || strings.HasSuffix(host, ".sinaimg.cn") || strings.HasSuffix(host, ".sinajs.cn") || strings.HasSuffix(host, ".weibo.com") || host == "video.weibocdn.com" || strings.HasSuffix(host, ".video.weibocdn.com")
}
func mediaURL(raw string) (*url.URL, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return nil, apiError{400, "INVALID_ASSET_URL", "Asset URL is invalid"}
	}
	u.Host = strings.ToLower(u.Host)
	if u.Scheme == "http" && u.Port() == "80" {
		u.Host = u.Hostname()
	}
	if u.Scheme == "http" && allowedMediaHost(u.Hostname()) {
		u.Scheme = "https"
	}
	if u.Port() == "443" && u.Scheme == "https" {
		u.Host = u.Hostname()
	}
	if u.Scheme != "https" || u.Port() != "" || u.User != nil || !allowedMediaHost(u.Hostname()) {
		return nil, apiError{400, "ASSET_URL_NOT_ALLOWED", "Asset URL is not allowed"}
	}
	return u, nil
}

func mediaCookies(raw string, u *url.URL) string {
	return weiboclient.CookieHeaderFromJSON(raw, u)
}
func mediaUserAgent() string {
	return weiboclient.BrowserUserAgent()
}
func detectedImageContentType(ct string, body []byte) (string, bool) {
	lower := strings.ToLower(strings.TrimSpace(strings.Split(ct, ";")[0]))
	if lower == "image/jpg" {
		return "image/jpeg", true
	}
	if strings.HasPrefix(lower, "image/") {
		return lower, true
	}
	if lower == "" || lower == "application/octet-stream" {
		if kind := imageType(body); kind != "" {
			return kind, true
		}
	}
	return "", false
}

func cacheKey(raw, account string) string {
	u, err := url.Parse(raw)
	if err == nil && (strings.HasSuffix(u.Hostname(), ".sinaimg.cn") || strings.HasSuffix(u.Hostname(), ".sinajs.cn")) {
		return account + ":" + u.Scheme + "://" + u.Hostname() + u.EscapedPath()
	}
	return account + ":" + raw
}
func (s *Server) proxyMedia(r *request) (any, error) {
	var cookies string
	err := s.gdb(r.Context()).Model(&models.Account{}).
		Where("owner_user_id = ? AND account_id = ?", r.owner, r.q.Get("accountId")).
		Select("COALESCE(cookies_json, '')").
		Take(&cookies).Error
	if isNotFound(err) {
		return nil, accountMissing
	}
	if err != nil {
		return nil, err
	}
	u, err := mediaURL(r.q.Get("url"))
	if err != nil {
		return nil, err
	}
	maxBytes := maxAssetBytes
	if r.mediaLimit > 0 {
		maxBytes = min(maxBytes, r.mediaLimit)
	}
	wantsMP3 := r.q.Get("transcode") == "mp3"
	if wantsMP3 && !amrExtension.MatchString(u.Path) && !amrExtension.MatchString(u.Query().Get("fid")) && !amrExtension.MatchString(r.q.Get("filename")) {
		return nil, apiError{400, "ASSET_TRANSCODE_NOT_ALLOWED", "Only AMR audio may be transcoded"}
	}
	canLookupCache := !wantsMP3 && r.Header.Get("Range") == ""
	key := cacheKey(r.q.Get("url"), r.q.Get("accountId"))
	if canLookupCache && !r.q.Has("refresh") {
		var cached models.ProxyCache
		err := s.gdb(r.Context()).
			Select("content_type, data, expires_at").
			Where("cache_key = ? AND (expires_at IS NULL OR expires_at > ?)", key, time.Now().Unix()).
			Take(&cached).Error
		if err == nil {
			if len(cached.Data) > maxBytes {
				return nil, apiError{413, "ASSET_TOO_LARGE", "Asset exceeds export size limit"}
			}
			if cached.ExpiresAt != nil {
				if imgCT, isImg := detectedImageContentType(cached.ContentType, cached.Data); isImg {
					if err := s.storeMedia(r.Context(), key, imgCT, cached.Data, nil); err != nil {
						return nil, err
					}
				}
			}
			return mediaDownload(r, mediaReply{200, map[string]string{"content-type": cached.ContentType, "cache-control": "private, max-age=3600"}, cached.Data}), nil
		}
		if !isNotFound(err) {
			return nil, err
		}
	}
	if u.Hostname() == "upload.api.weibo.com" {
		u.Path = strings.Replace(u.Path, "/msget_thumbnail", "/msget", 1)
		if strings.Contains(u.Path, "/mss/msget") {
			q := u.Query()
			if !q.Has("source") {
				q.Set("source", "209678993")
			}
			if !q.Has("imageType") {
				q.Set("imageType", "origin")
			}
			for _, k := range []string{"high", "width", "size"} {
				q.Del(k)
			}
			u.RawQuery = q.Encode()
		}
	}
	limit := maxBytes
	if wantsMP3 {
		limit = maxAMRBytes
	}
	dynamic := u.Hostname() == "photo.weibo.com" && dynamicEmojiPath.MatchString(u.Path) && u.RawQuery == "" && u.Fragment == ""
	if dynamic {
		limit = 2 * 1024 * 1024
	}
	upstream, err := s.media.fetch(r.Context(), u, cookies, r.Header.Get("Range"), wantsMP3, r.q.Has("refresh"), limit)
	if err != nil {
		return nil, err
	}
	if dynamic && upstream.status >= 200 && upstream.status < 300 && (strings.HasPrefix(upstream.headers["content-type"], "text/html") || strings.HasPrefix(upstream.headers["content-type"], "application/xhtml+xml")) {
		match := dynamicEmojiImage.FindSubmatch(upstream.body)
		if len(match) == 0 {
			return nil, apiError{502, "DYNAMIC_EMOJI_IMAGE_NOT_FOUND", "Weibo dynamic emoji page does not contain an image"}
		}
		image, err := u.Parse(string(match[1]))
		if err != nil {
			return nil, apiError{502, "INVALID_DYNAMIC_EMOJI_IMAGE", "Weibo dynamic emoji image URL is invalid"}
		}
		image, err = mediaURL(image.String())
		if err != nil || !strings.HasSuffix(image.Hostname(), ".sinaimg.cn") {
			return nil, apiError{502, "INVALID_DYNAMIC_EMOJI_IMAGE", "Weibo dynamic emoji image URL is not allowed"}
		}
		upstream, err = s.media.fetch(r.Context(), image, cookies, r.Header.Get("Range"), false, r.q.Has("refresh"), 2*1024*1024)
		if err != nil {
			return nil, err
		}
	}
	partial := upstream.status == 206 || upstream.headers["content-range"] != ""
	ct := upstream.headers["content-type"]
	if (upstream.status < 200 || upstream.status >= 300) && !partial {
		if expiredAsset.Match(upstream.body[:min(len(upstream.body), 300)]) {
			upstream.status = 404
		}
		upstream.headers = map[string]string{"content-type": ct, "cache-control": "no-store"}
		return mediaDownload(r, upstream), nil
	}
	if wantsMP3 {
		if upstream.status != 200 || partial {
			return nil, apiError{502, "ASSET_TRANSCODE_SOURCE_PARTIAL", "AMR source did not return a complete response"}
		}
		data, err := s.media.transcode(r.Context(), upstream.body)
		if err != nil {
			return nil, err
		}
		return mediaReply{200, map[string]string{"content-type": "audio/mpeg", "cache-control": "no-store"}, data}, nil
	}
	imgCT, isImage := detectedImageContentType(ct, upstream.body)
	if !wantsMP3 && isImage && !partial && len(upstream.body) > 0 {
		if !strings.HasPrefix(strings.ToLower(strings.TrimSpace(ct)), "image/") {
			upstream.headers["content-type"] = imgCT
		}
		if err = s.storeMedia(r.Context(), key, imgCT, upstream.body, nil); err != nil {
			return nil, err
		}
	}
	upstream.status = 200
	if partial {
		upstream.status = 206
	}
	upstream.headers["cache-control"] = "no-store"
	if isImage && !r.q.Has("refresh") {
		upstream.headers["cache-control"] = "private, max-age=3600"
	}
	upstream.headers["accept-ranges"] = "bytes"
	return mediaDownload(r, upstream), nil
}

var amrExtension = regexp.MustCompile(`(?i)\.amr(?:$|[?#])`)
var dynamicEmojiPath = regexp.MustCompile(`^/h5/comment/compic_id/[A-Za-z0-9][A-Za-z0-9:_-]{0,255}$`)
var dynamicEmojiImage = regexp.MustCompile(`(?i)<img\b[^>]*\bsrc\s*=\s*["']([^"']+)["']`)
var expiredAsset = regexp.MustCompile(`(?i)20345|does ?not exist`)
var filenameUnsafe = regexp.MustCompile(`[^\w一-鿿　-〿＀-￯.\-_ ()\[\]]`)

func mediaDownload(r *request, v mediaReply) mediaReply {
	if name := r.q.Get("filename"); name != "" && r.q.Get("transcode") == "" {
		v.headers["content-disposition"] = "attachment; filename*=UTF-8''" + strings.NewReplacer("+", "%20", "%28", "(", "%29", ")").Replace(url.QueryEscape(filenameUnsafe.ReplaceAllString(name, "_")))
	}
	return v
}
func (m *mediaProxy) fetch(parent context.Context, u *url.URL, cookies, byteRange string, mp3, refresh bool, limit int) (mediaReply, error) {
	ctx, cancel := context.WithTimeout(parent, 30*time.Second)
	select {
	case m.fetchSlots <- struct{}{}:
		cancel()
	case <-ctx.Done():
		cancel()
		return mediaReply{}, apiError{503, "ASSET_PROXY_BUSY", "Asset proxy is busy"}
	}
	defer func() { <-m.fetchSlots }()
	ctx, cancel = context.WithTimeout(parent, 60*time.Second)
	defer cancel()
	for redirects := 0; ; redirects++ {
		var resp *http.Response
		for attempt := 0; ; attempt++ {
			req, _ := http.NewRequestWithContext(ctx, "GET", u.String(), nil)
			cookie := mediaCookies(cookies, u)
			if cookie == "" && (u.Hostname() == "upload.api.weibo.com" || strings.HasSuffix(u.Hostname(), ".weibo.com")) {
				return mediaReply{}, apiError{400, "ASSET_COOKIES_REQUIRED", "No saved Weibo cookies for this account. Run collector after logging in."}
			}
			for k, v := range map[string]string{"Cookie": cookie, "Referer": "https://api.weibo.com/chat", "Origin": "https://api.weibo.com", "User-Agent": mediaUserAgent(), "Accept": "*/*", "Accept-Language": "zh-CN,zh;q=0.9,en;q=0.8", "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Site": "same-site"} {
				if v != "" {
					req.Header.Set(k, v)
				}
			}
			if !mp3 && byteRange != "" {
				req.Header.Set("Range", byteRange)
			}
			if refresh {
				req.Header.Set("Cache-Control", "no-cache")
				req.Header.Set("Pragma", "no-cache")
			}
			var err error
			resp, err = m.client.Do(req)
			if err != nil {
				if ctx.Err() != nil {
					return mediaReply{}, apiError{504, "ASSET_FETCH_TIMEOUT", "Upstream asset request timed out"}
				}
				return mediaReply{}, apiError{502, "ASSET_FETCH_FAILED", "Upstream asset request failed"}
			}
			transient := resp.StatusCode == 418 || resp.StatusCode == 429 || resp.StatusCode == 500 || resp.StatusCode == 502 || resp.StatusCode == 503 || resp.StatusCode == 504
			if attempt >= 2 || !transient {
				break
			}
			resp.Body.Close()
			select {
			case <-ctx.Done():
				return mediaReply{}, apiError{504, "ASSET_FETCH_TIMEOUT", "Upstream asset request timed out"}
			case <-time.After(time.Duration(attempt+1) * 300 * time.Millisecond):
			}
		}
		if resp.StatusCode == 301 || resp.StatusCode == 302 || resp.StatusCode == 303 || resp.StatusCode == 307 || resp.StatusCode == 308 {
			resp.Body.Close()
			location := resp.Header.Get("Location")
			if location == "" {
				return mediaReply{}, apiError{502, "INVALID_ASSET_REDIRECT", "Upstream redirect has no Location header"}
			}
			if redirects >= 3 {
				return mediaReply{}, apiError{502, "TOO_MANY_ASSET_REDIRECTS", "Upstream redirected too many times"}
			}
			next, err := u.Parse(location)
			if err != nil {
				return mediaReply{}, apiError{502, "INVALID_ASSET_REDIRECT", "Upstream redirect URL is invalid"}
			}
			u, err = mediaURL(next.String())
			if err != nil {
				return mediaReply{}, err
			}
			continue
		}
		if resp.ContentLength > int64(limit) {
			resp.Body.Close()
			return mediaReply{}, apiError{413, "ASSET_TOO_LARGE", "Upstream asset exceeds the size limit"}
		}
		body, err := io.ReadAll(io.LimitReader(resp.Body, int64(limit)+1))
		resp.Body.Close()
		if len(body) > limit {
			return mediaReply{}, apiError{413, "ASSET_TOO_LARGE", "Upstream asset exceeds the size limit"}
		}
		if err != nil {
			if ctx.Err() != nil {
				return mediaReply{}, apiError{504, "ASSET_FETCH_TIMEOUT", "Upstream asset request timed out"}
			}
			return mediaReply{}, apiError{502, "ASSET_FETCH_FAILED", "Upstream asset request failed"}
		}
		ct := resp.Header.Get("Content-Type")
		if ct == "" {
			ct = "application/octet-stream"
		}
		headers := map[string]string{"content-type": ct}
		if v := resp.Header.Get("Content-Range"); v != "" {
			headers["content-range"] = v
		}
		return mediaReply{resp.StatusCode, headers, body}, nil
	}
}

type cappedOutput struct {
	bytes.Buffer
	limit    int
	overflow bool
	cancel   context.CancelFunc
}

func (b *cappedOutput) Write(p []byte) (int, error) {
	if b.Len()+len(p) > b.limit {
		b.overflow = true
		b.cancel()
		return 0, errors.New("output limit")
	}
	return b.Buffer.Write(p)
}
func (m *mediaProxy) transcode(parent context.Context, input []byte) ([]byte, error) {
	if len(input) > maxAMRBytes {
		return nil, apiError{413, "ASSET_TOO_LARGE", "AMR audio exceeds the size limit"}
	}
	if !bytes.HasPrefix(input, []byte("#!AMR\n")) && !bytes.HasPrefix(input, []byte("#!AMR-WB\n")) {
		return nil, apiError{415, "ASSET_TRANSCODE_UNSUPPORTED", "Asset is not an AMR audio file"}
	}
	select {
	case m.transcodeSlots <- struct{}{}:
	default:
		return nil, apiError{503, "ASSET_PROXY_BUSY", "Asset proxy is busy"}
	}
	defer func() { <-m.transcodeSlots }()
	ctx, cancel := context.WithTimeout(parent, m.transcodeTimeout)
	defer cancel()
	out := &cappedOutput{limit: maxMP3Bytes, cancel: cancel}
	cmd := exec.CommandContext(ctx, m.ffmpeg, "-hide_banner", "-loglevel", "error", "-f", "amr", "-i", "pipe:0", "-vn", "-map_metadata", "-1", "-f", "mp3", "-codec:a", "libmp3lame", "-b:a", "128k", "pipe:1")
	cmd.Stdin = bytes.NewReader(input)
	cmd.Stdout = out
	cmd.Stderr = io.Discard
	cmd.WaitDelay = time.Second
	err := cmd.Run()
	if out.overflow {
		return nil, apiError{413, "ASSET_TRANSCODE_TOO_LARGE", "Converted audio exceeds the size limit"}
	}
	if ctx.Err() != nil {
		return nil, apiError{504, "ASSET_TRANSCODE_TIMEOUT", "AMR audio conversion timed out"}
	}
	if err != nil || out.Len() == 0 {
		return nil, apiError{502, "ASSET_TRANSCODE_FAILED", "AMR audio conversion failed"}
	}
	return out.Bytes(), nil
}

func (m *mediaProxy) startPruning(orm *gorm.DB) {
	if orm == nil {
		return
	}
	ctx, cancel := context.WithCancel(context.Background())
	m.stopPrune = cancel
	m.pruneDone = make(chan struct{})
	go func() {
		defer close(m.pruneDone)
		tick := time.NewTicker(24 * time.Hour)
		defer tick.Stop()
		for {
			err := orm.WithContext(ctx).Where("expires_at <= ?", time.Now().Unix()).Delete(&models.ProxyCache{}).Error
			if err != nil && ctx.Err() == nil {
				log.Printf("media cache pruning failed: %T", err)
			}
			select {
			case <-ctx.Done():
				return
			case <-tick.C:
			}
		}
	}()
}
func (m *mediaProxy) close() {
	if m.leaseConn != nil {
		m.leaseConn.Close()
	}
	if m.lease != nil {
		m.lease.Close()
	}
	if m.cache != nil {
		m.cache.Close()
	}
	if m.stopPrune != nil {
		m.stopPrune()
		<-m.pruneDone
	}
}

func (m *mediaProxy) configureCache(cfg workerconfig.Application) error {
	if cfg.RedisURL == "" {
		return nil
	}
	opt, err := redis.ParseURL(cfg.RedisURL)
	if err != nil {
		return errors.New("invalid redisUrl")
	}
	m.cacheTimeout = time.Duration(cfg.RedisConnectTimeoutMS * float64(time.Millisecond))
	if m.cacheTimeout <= 0 {
		m.cacheTimeout = time.Second
	}
	approved, err := readStoreApproval()
	if err != nil {
		return err
	}
	if approved != nil {
		opt.OnConnect = func(ctx context.Context, conn *redis.Conn) error {
			actual, err := inspectRedisConnection(ctx, conn)
			if err != nil {
				return err
			}
			if *actual != *approved.Original.Redis {
				return errors.New("execution Redis identity differs from approval")
			}
			return nil
		}
	}
	opt.ContextTimeoutEnabled = true
	opt.DialTimeout = m.cacheTimeout
	opt.MaxRetries = -1
	m.cache = redis.NewClient(opt)
	return nil
}

// The fence lives separately from the legacy JSON value. PG allocates an xid8
// while holding the per-key transaction lock, ordering concurrent writers even
// across processes. Compare decimal strings (Lua numbers lose xid precision).
const invalidateMediaCache = `
if redis.call('GET', KEYS[3]) ~= ARGV[2] then return 0 end
local prior = redis.call('GET', KEYS[2])
local token = ARGV[1]
if prior and string.sub(prior,1,#ARGV[2]) == ARGV[2] and (#prior > #token or (#prior == #token and prior > token)) then return 0 end
redis.call('SET', KEYS[2], token)
redis.call('DEL', KEYS[1])
return 1`
const publishMediaCache = `
if redis.call('GET', KEYS[3]) ~= ARGV[3] then return 0 end
if redis.call('GET', KEYS[2]) ~= ARGV[1] then return 0 end
redis.call('SET', KEYS[1], ARGV[2], 'EX', 3600)
return 1`

func (s *Server) storeMedia(ctx context.Context, key, ct string, data []byte, expiry any) error {
	if s.media.leaseConn != nil {
		if err := s.media.leaseConn.PingContext(ctx); err != nil {
			return apiError{503, "ASSET_CACHE_UNAVAILABLE", "Media writer lease is unavailable"}
		}
	}
	var savedExpiry *int64
	var token string
	cacheKeys := []string{"proxy_cache:" + key, "proxy_cache_fence:" + key, s.media.generationKey}
	cacheError := apiError{503, "ASSET_CACHE_UNAVAILABLE", "Shared media cache is unavailable"}
	// The lock also covers first insertion. Do not hold a DB transaction while
	// publishing: a timed-out Redis command can still arrive after the next writer.
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		if err := models.AdvisoryXactLockShared(tx, mediaGenerationLock); err != nil {
			return err
		}
		if err := models.AdvisoryXactLockHashExt(tx, key, 739031); err != nil {
			return err
		}
		if s.media.cache != nil {
			if err := tx.Table("(SELECT 1) AS _").Select("pg_current_xact_id()::text").Scan(&token).Error; err != nil {
				return err
			}
			token = s.media.generation + "|" + token
			deadline, cancel := context.WithTimeout(ctx, s.media.cacheTimeout)
			accepted, err := s.media.cache.Eval(deadline, invalidateMediaCache, cacheKeys, token, s.media.generation).Int()
			cancel()
			if err != nil || accepted != 1 {
				return cacheError
			}
		}
		var expPtr *int64
		if expiry != nil {
			switch e := expiry.(type) {
			case int64:
				expPtr = &e
			case int:
				v := int64(e)
				expPtr = &v
			}
		}
		rec := models.ProxyCache{
			CacheKey:    key,
			ContentType: ct,
			Data:        data,
			ExpiresAt:   expPtr,
		}
		if err := tx.Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "cache_key"}},
			DoUpdates: clause.Assignments(map[string]any{
				"content_type": gorm.Expr("excluded.content_type"),
				"data":         gorm.Expr("excluded.data"),
				"expires_at":   gorm.Expr("CASE WHEN proxy_cache.expires_at IS NULL THEN NULL ELSE excluded.expires_at END"),
			}),
		}).Create(&rec).Error; err != nil {
			return err
		}
		savedExpiry = rec.ExpiresAt
		return nil
	})
	if err != nil {
		return err
	}
	if s.media.cache != nil {
		deadline, cancel := context.WithTimeout(ctx, s.media.cacheTimeout)
		defer cancel()
		payload := jsonBytes(object{"ct": ct, "d": base64.StdEncoding.EncodeToString(data), "p": savedExpiry == nil})
		// A superseded publication is a successful no-op. Invalidation's monotonic
		// comparison also fences commands that arrive late after a timeout/rollback.
		if err := s.media.cache.Eval(deadline, publishMediaCache, cacheKeys, token, payload, s.media.generation).Err(); err != nil {
			return cacheError
		}
	}
	return nil
}
