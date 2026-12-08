package viewer

import (
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
	"weibogroup/internal/weiboclient"
)

type imageSource struct {
	url     string
	preview bool
}

var imagePID = regexp.MustCompile(`^[A-Za-z0-9]{16,80}$`)
var imageExtension = regexp.MustCompile(`(?i)\.(?:png|jpe?g|webp|gif)(?:$|[?#])`)
var fileExtension = regexp.MustCompile(`(?i)\.[a-z0-9]{1,8}(?:$|[?#])`)

func archivedImages(asset object) []imageSource {
	sources := []imageSource{}
	positions := map[string]int{}
	add := func(value any, preview bool) {
		u, ok := value.(string)
		if !ok || u == "" || len(sources) >= 256 {
			return
		}
		if i, ok := positions[u]; ok {
			sources[i] = imageSource{u, preview}
			return
		}
		positions[u] = len(sources)
		sources = append(sources, imageSource{u, preview})
	}
	metadata := obj(asset["metadata"])
	var pictures func(object, int)
	pictures = func(value object, depth int) {
		if value == nil || depth > 3 {
			return
		}
		switch images := value["images"].(type) {
		case []any:
			for _, v := range images[:min(len(images), 18)] {
				add(v, false)
			}
		case []string:
			for _, v := range images[:min(len(images), 18)] {
				add(v, false)
			}
		}
		pictures(obj(value["quotedPost"]), depth+1)
	}
	pictures(metadata, 0)
	kind, key := txt(asset["assetType"]), txt(asset["assetKey"])
	switch kind {
	case "image", "image_pid":
		add(asset["url"], false)
		if len(sources) == 0 && imagePID.MatchString(key) {
			add("https://wx1.sinaimg.cn/large/"+key+".jpg", false)
		}
	case "fid":
		name, ok := asset["title"].(string)
		if !ok {
			name = key
		}
		if imageExtension.MatchString(name) || !fileExtension.MatchString(name) {
			add(weiboclient.FileMSGetURL(key), false)
		}
	default:
		if len(sources) == 0 && imageExtension.MatchString(txt(asset["url"])) {
			add(asset["url"], false)
		}
	}
	if len(sources) == 0 {
		add(metadata["thumbnailUrl"], true)
	}
	return sources
}
func imageType(data []byte) string {
	switch {
	case len(data) >= 24 && bytes.Equal(data[:8], []byte{137, 80, 78, 71, 13, 10, 26, 10}) && string(data[12:16]) == "IHDR":
		return "image/png"
	case len(data) >= 4 && data[0] == 255 && data[1] == 216 && data[2] == 255:
		return "image/jpeg"
	case len(data) >= 13 && (string(data[:6]) == "GIF87a" || string(data[:6]) == "GIF89a"):
		return "image/gif"
	case len(data) >= 16 && string(data[:4]) == "RIFF" && string(data[8:12]) == "WEBP":
		return "image/webp"
	}
	return ""
}
func (s *Server) messageImage(r *request) (any, error) {
	key := object{}
	for _, name := range []string{"accountId", "groupId", "messageId", "assetType", "assetKey"} {
		key[name] = r.q.Get(name)
	}
	assets, err := s.assets(r, []object{key}, true)
	if err != nil {
		return nil, err
	}
	missing := apiError{404, "IMAGE_NOT_FOUND", "Archived image not found"}
	if len(assets) == 0 {
		return nil, missing
	}
	sources := archivedImages(assets[0])
	index := r.num("imageIndex", 0)
	if index < 0 || index >= len(sources) {
		return nil, missing
	}
	source := sources[index]
	u, err := mediaURL(source.url)
	if err != nil || !(strings.HasSuffix(u.Hostname(), ".sinaimg.cn") || u.Hostname() == "upload.api.weibo.com" && (u.Path == "/2/mss/msget" || u.Path == "/2/mss/msget_thumbnail") || u.Hostname() == "photo.weibo.com" && dynamicEmojiPath.MatchString(u.Path)) {
		return nil, apiError{400, "ASSET_URL_NOT_ALLOWED", "Stored image source is not a recognized image endpoint"}
	}
	proxy := *r
	proxy.Request = r.Request.Clone(r.Context())
	proxy.Header.Del("Range")
	proxy.q = url.Values{"accountId": {r.q.Get("accountId")}, "url": {source.url}}
	proxy.mediaLimit = 20 * 1024 * 1024
	result, err := s.proxyMedia(&proxy)
	if err != nil {
		var ae apiError
		if errors.As(err, &ae) {
			ae.message = "Archived image source could not be read"
			return nil, ae
		}
		return nil, err
	}
	media := result.(mediaReply)
	if media.status == 404 || media.status == 410 {
		return nil, missing
	}
	if media.status != 200 || media.headers["content-range"] != "" {
		return nil, apiError{502, "IMAGE_SOURCE_UNAVAILABLE", "Image source is unavailable"}
	}
	kind := imageType(media.body)
	declared := strings.Replace(strings.ToLower(strings.TrimSpace(strings.Split(media.headers["content-type"], ";")[0])), "image/jpg", "image/jpeg", 1)
	if kind == "" || declared != "" && declared != kind && declared != "application/octet-stream" {
		return nil, apiError{415, "IMAGE_UNSUPPORTED_FORMAT", "Only PNG, JPEG, WebP and GIF images are supported"}
	}
	binding := digest(string(jsonBytes([]any{key["accountId"], key["groupId"], key["messageId"], key["assetType"], key["assetKey"], index})))
	preview := "0"
	if source.preview {
		preview = "1"
	}
	return mediaReply{200, map[string]string{"content-type": kind, "cache-control": "private, no-store", "x-content-type-options": "nosniff", "x-weibogroup-image-binding": binding, "x-weibogroup-image-sha256": digest(string(media.body)), "x-weibogroup-image-count": strconv.Itoa(len(sources)), "x-weibogroup-image-preview": preview}, media.body}, nil
}

func (s *Server) emoji(r *request) (any, error) {
	name := r.PathValue("filename")
	result, err, _ := s.media.emojiFlight.Do(name, func() (any, error) {
		ctx, cancel := context.WithTimeout(context.Background(), 15*time.Second)
		defer cancel()
		headers := map[string]string{"cache-control": "public, max-age=31536000, immutable"}
		var emoji models.WeiboEmojiAsset
		err := s.gdb(ctx).Select("content_type, data").Where("filename = ?", name).Take(&emoji).Error
		if err == nil {
			headers["content-type"] = emoji.ContentType
			return mediaReply{200, headers, emoji.Data}, nil
		}
		if !isNotFound(err) {
			return nil, err
		}
		source := "https://img.t.sinajs.cn/t3/style/images/common/face/emimage/" + url.PathEscape(name)
		req, _ := http.NewRequestWithContext(ctx, "GET", source, nil)
		req.Header.Set("Accept", "image/png,image/gif;q=0.9,*/*;q=0.1")
		req.Header.Set("Referer", "https://weibo.com/")
		req.Header.Set("User-Agent", "weibogroup-emoji-fetcher")
		response, err := s.media.client.Do(req)
		if err != nil {
			if ctx.Err() != nil {
				return nil, apiError{504, "EMOJI_FETCH_TIMEOUT", "Emoji CDN request timed out"}
			}
			return nil, apiError{502, "EMOJI_FETCH_FAILED", "Emoji CDN request failed"}
		}
		defer response.Body.Close()
		if response.StatusCode == 404 || response.StatusCode == 410 {
			return nil, apiError{404, "EMOJI_NOT_FOUND", "Emoji was not found on the Weibo CDN"}
		}
		if response.StatusCode >= 300 && response.StatusCode < 400 {
			return nil, apiError{502, "EMOJI_FETCH_FAILED", "Emoji CDN request failed"}
		}
		if response.StatusCode < 200 || response.StatusCode >= 300 {
			return nil, apiError{502, "EMOJI_FETCH_FAILED", fmt.Sprintf("Emoji CDN returned HTTP %d", response.StatusCode)}
		}
		var contentType string
		var body []byte
		contentType = strings.ToLower(strings.TrimSpace(strings.Split(response.Header.Get("Content-Type"), ";")[0]))
		if contentType == "" || contentType == "application/octet-stream" {
			contentType = "image/png"
			if strings.HasSuffix(strings.ToLower(name), ".gif") {
				contentType = "image/gif"
			}
		}
		if contentType != "image/png" && contentType != "image/gif" {
			return nil, apiError{502, "EMOJI_TYPE_NOT_ALLOWED", "Upstream returned an unsupported emoji type"}
		}
		if response.ContentLength > 2*1024*1024 {
			return nil, apiError{413, "EMOJI_TOO_LARGE", "Upstream emoji exceeds the size limit"}
		}
		body, err = io.ReadAll(io.LimitReader(response.Body, 2*1024*1024+1))
		if len(body) > 2*1024*1024 {
			return nil, apiError{413, "EMOJI_TOO_LARGE", "Upstream emoji exceeds the size limit"}
		}
		if err != nil {
			if ctx.Err() != nil {
				return nil, apiError{504, "EMOJI_FETCH_TIMEOUT", "Emoji CDN request timed out"}
			}
			return nil, err
		}
		if len(body) == 0 {
			return nil, apiError{502, "EMPTY_EMOJI", "Upstream returned an empty emoji"}
		}
		rec := models.WeiboEmojiAsset{
			Filename:    name,
			SourceURL:   source,
			ContentType: contentType,
			Data:        body,
			FetchedAt:   time.Now().Unix(),
		}
		err = s.gdb(ctx).Clauses(clause.OnConflict{
			Columns: []clause.Column{{Name: "filename"}},
			DoUpdates: clause.Assignments(map[string]any{
				"source_url":   gorm.Expr("excluded.source_url"),
				"content_type": gorm.Expr("excluded.content_type"),
				"data":         gorm.Expr("excluded.data"),
				"fetched_at":   gorm.Expr("excluded.fetched_at"),
			}),
		}).Create(&rec).Error
		if err != nil {
			return nil, err
		}
		headers["content-type"] = contentType
		return mediaReply{200, headers, body}, nil
	})
	return result, err
}
