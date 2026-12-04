package viewer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
)

var videoIDPattern = regexp.MustCompile(`^1034:\d{10,30}$`)
var shortVideoPattern = regexp.MustCompile(`^/[A-Za-z0-9]{5,20}$`)
var shortVideoAnchor = regexp.MustCompile(`(?i)<a\b[^>]*\bhref\s*=\s*["']([^"']+)["']`)
var videoQuality = regexp.MustCompile(`\d+`)

func videoLink(raw string) (string, bool) {
	u, e := url.Parse(raw)
	if e != nil || u.User != nil || u.Port() != "" || (u.Scheme != "http" && u.Scheme != "https") {
		return "", false
	}
	id := ""
	if u.Hostname() == "video.weibo.com" && u.Path == "/show" {
		id = u.Query().Get("fid")
	}
	if u.Hostname() == "weibo.com" && strings.HasPrefix(u.Path, "/tv/show/") {
		id = strings.TrimSuffix(strings.TrimPrefix(u.Path, "/tv/show/"), "/")
	}
	if videoIDPattern.MatchString(id) {
		return id, false
	}
	return "", u.Hostname() == "t.cn" && u.RawQuery == "" && u.Fragment == "" && shortVideoPattern.MatchString(u.Path)
}
func videoStream(raw any) string {
	value, ok := raw.(string)
	if !ok || len(value) > 8192 {
		return ""
	}
	if strings.HasPrefix(value, "//") {
		value = "https:" + value
	}
	u, e := mediaURL(value)
	if e != nil || !strings.HasSuffix(strings.ToLower(u.Path), ".mp4") {
		return ""
	}
	return u.String()
}
func videoText(resp *http.Response, limit int) ([]byte, error) {
	defer resp.Body.Close()
	if resp.ContentLength > int64(limit) {
		return nil, apiError{502, "VIDEO_METADATA_TOO_LARGE", "Video metadata exceeds the size limit"}
	}
	b, e := io.ReadAll(io.LimitReader(resp.Body, int64(limit)+1))
	if len(b) > limit {
		return nil, apiError{502, "VIDEO_METADATA_TOO_LARGE", "Video metadata exceeds the size limit"}
	}
	return b, e
}
func (s *Server) resolveVideo(r *request) (result any, err error) {
	r.w.Header().Set("Cache-Control", "no-store")
	defer func() {
		if err != nil {
			var ae apiError
			if !errors.As(err, &ae) {
				err = apiError{502, "VIDEO_UNAVAILABLE", "Could not load the video. Try again or open it on Weibo."}
			}
		}
	}()
	var cookies string
	err = s.db.QueryRowContext(r.Context(), `select coalesce(cookies_json,'') from accounts where owner_user_id=$1 and account_id=$2`, r.owner, r.q.Get("accountId")).Scan(&cookies)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, accountMissing
	}
	if err != nil {
		return nil, err
	}
	source := r.q.Get("url")
	id, short := videoLink(source)
	if id == "" && !short {
		return nil, apiError{400, "VIDEO_LINK_NOT_SUPPORTED", "This link is not a supported Weibo video"}
	}
	endpoint, _ := url.Parse("https://weibo.com/tv/api/component")
	cookie := mediaCookies(cookies, endpoint)
	if cookie == "" {
		return nil, apiError{400, "VIDEO_COOKIES_REQUIRED", "Saved Weibo login is required to load this video"}
	}
	select {
	case s.media.videoSlots <- struct{}{}:
	default:
		return nil, apiError{503, "VIDEO_RESOLVE_BUSY", "Video resolver is busy"}
	}
	defer func() { <-s.media.videoSlots }()
	ctx, cancel := context.WithTimeout(r.Context(), 15*time.Second)
	defer cancel()
	for hop := 0; id == "" && hop < 3; hop++ {
		if !short {
			return nil, apiError{400, "VIDEO_LINK_NOT_SUPPORTED", "This link is not a supported Weibo video"}
		}
		u, _ := url.Parse(source)
		u.Scheme = "https"
		req, _ := http.NewRequestWithContext(ctx, "GET", u.String(), nil)
		req.Header.Set("User-Agent", "Mozilla/5.0")
		req.Header.Set("Referer", "https://weibo.com/")
		resp, e := s.media.client.Do(req)
		if e != nil {
			return nil, e
		}
		location := resp.Header.Get("Location")
		if location != "" {
			resp.Body.Close()
		} else {
			data, e := videoText(resp, 64*1024)
			if e != nil {
				return nil, e
			}
			if match := shortVideoAnchor.FindSubmatch(data); len(match) > 0 {
				location = string(match[1])
			}
		}
		if location == "" {
			break
		}
		next, e := u.Parse(strings.ReplaceAll(location, "&amp;", "&"))
		if e != nil {
			break
		}
		source = next.String()
		id, short = videoLink(source)
	}
	if id == "" {
		return nil, apiError{400, "VIDEO_LINK_NOT_SUPPORTED", "This link does not resolve to a Weibo video"}
	}
	endpoint.RawQuery = url.Values{"page": {"/tv/show/" + id}}.Encode()
	req, _ := http.NewRequestWithContext(ctx, "POST", endpoint.String(), strings.NewReader(url.Values{"data": {string(jsonBytes(object{"Component_Play_Playinfo": object{"oid": id}}))}}.Encode()))
	for k, v := range map[string]string{"Cookie": cookie, "Referer": "https://weibo.com/tv/show/" + id, "Origin": "https://weibo.com", "User-Agent": "Mozilla/5.0", "Content-Type": "application/x-www-form-urlencoded"} {
		req.Header.Set(k, v)
	}
	resp, e := s.media.client.Do(req)
	if e != nil {
		return nil, e
	}
	data, e := videoText(resp, 2*1024*1024)
	if e != nil {
		return nil, e
	}
	unavailable := apiError{502, "VIDEO_UNAVAILABLE", "Video information is unavailable"}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return nil, unavailable
	}
	var body object
	if json.Unmarshal(data, &body) != nil || fmt.Sprint(body["code"]) != "100000" {
		return nil, unavailable
	}
	nested, _ := body["data"].(map[string]any)
	info, _ := nested["Component_Play_Playinfo"].(map[string]any)
	urls, _ := info["urls"].(map[string]any)
	keys := []string{}
	for key := range urls {
		keys = append(keys, key)
	}
	quality := func(v string) int { n, _ := strconv.Atoi(videoQuality.FindString(v)); return n }
	sort.Slice(keys, func(i, j int) bool { return quality(keys[i]) > quality(keys[j]) })
	stream := ""
	for _, key := range keys {
		if stream = videoStream(urls[key]); stream != "" {
			break
		}
	}
	if stream == "" {
		stream = videoStream(info["stream_url"])
	}
	if stream == "" {
		return nil, apiError{502, "VIDEO_UNAVAILABLE", "No playable video is available"}
	}
	output := object{"videoUrl": stream}
	if title := txt(info["title"]); title != "" {
		chars := []rune(title)
		output["title"] = string(chars[:min(len(chars), 200)])
	}
	if duration, ok := info["duration"].(float64); ok && duration >= 0 {
		output["durationSeconds"] = duration
	}
	if cover, e := endpoint.Parse(txt(info["cover_image"])); e == nil {
		if cover.Scheme == "http" {
			cover.Scheme = "https"
		}
		if cover.Scheme == "https" && cover.Port() == "" && cover.User == nil && strings.HasSuffix(cover.Hostname(), ".sinaimg.cn") {
			output["thumbnailUrl"] = cover.String()
		}
	}
	return output, nil
}
