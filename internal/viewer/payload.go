package viewer

import (
	"fmt"
	"html"
	"math"
	"net/url"
	"regexp"
	"slices"
	"sort"
	"strconv"
	"strings"
	"unicode/utf16"

	whatwg "github.com/nlnwa/whatwg-url/url"

	"weibogroup/internal/jsvalue"
)

type parsedQuote map[string]any

var quoteSender = regexp.MustCompile(`^@([^:：]{1,80})[:：]`)

func parseQuote(s string, depth int) any {
	const sep = "」\n- - - - - - - - - - - - - - -\n"
	at := strings.LastIndex(s, sep)
	if depth >= 10 || !strings.HasPrefix(s, "「") || at < len("「") {
		return nil
	}
	content := s[len("「"):at]
	var sender any
	if m := quoteSender.FindStringSubmatch(content); m != nil {
		sender = m[1]
		content = content[len(m[0]):]
	}
	nested := parseQuote(content, depth+1)
	if nested == nil && content != "" {
		nested = parsedQuote{"sender": nil, "text": content, "nested": nil}
	}
	return parsedQuote{"sender": sender, "text": s[at+len(sep):], "nested": nested, "quotedContent": content}
}

func obj(v any) object { o, _ := v.(map[string]any); return o }
func first(o object, keys ...string) any {
	for _, k := range keys {
		if o[k] != nil {
			return o[k]
		}
	}
	return nil
}

func webURL(v any, native bool) string {
	s := jsvalue.Trim(txt(v))
	s = bounded(s, 4096)
	if s == "" {
		return ""
	}
	if strings.HasPrefix(s, "//") {
		s = "https:" + s
	}
	u, err := whatwg.Parse(s)
	if err != nil || u.Username() != "" || u.Password() != "" || !(u.Scheme() == "https" || u.Scheme() == "http" || native && u.Scheme() == "sinaweibo") {
		return ""
	}
	return u.Href(false)
}

func firstURL(o object, native bool, keys ...string) string {
	for _, k := range keys {
		v := o[k]
		if inner := obj(v); inner != nil {
			v = inner["url"]
		}
		if s := webURL(v, native); s != "" {
			return s
		}
	}
	return ""
}

var (
	tags       = regexp.MustCompile(`<[^>]*>`)
	scriptTags = regexp.MustCompile(`(?is)<script\b[^>]*>.*?</script>|<style\b[^>]*>.*?</style>`)
	linkTags   = regexp.MustCompile(`(?is)<a\b[^>]*href=["']([^"']+)["'][^>]*>(.*?)</a>`)
	imgTags    = regexp.MustCompile(`(?is)<img\b[^>]*alt=["']([^"']*)["'][^>]*>`)
	brTags     = regexp.MustCompile(`(?i)<br\s*/?\s*>|</p\s*>`)
	videoID    = regexp.MustCompile(`^1034:[0-9]{10,30}$`)
	shortPath  = regexp.MustCompile(`^/[A-Za-z0-9]{5,20}$`)
	textLinks  = regexp.MustCompile(`https?://[^\s<>"'\x{200b}]+`)
	entity     = regexp.MustCompile(`(?i)&(#x[0-9a-f]+|#[0-9]+|amp|lt|gt|quot|apos|nbsp);`)
	picID      = regexp.MustCompile(`(?i)^[0-9a-z]{16,80}$`)
)

func bounded(s string, limit int) string {
	if len(s) <= limit {
		return s
	}
	u := utf16.Encode([]rune(s))
	return string(utf16.Decode(u[:min(limit, len(u))]))
}

func decodeEntities(s string) string {
	return entity.ReplaceAllStringFunc(s, func(match string) string {
		key := strings.ToLower(match[1 : len(match)-1])
		if strings.HasPrefix(key, "#") {
			base := 10
			t := key[1:]
			if strings.HasPrefix(t, "x") {
				base = 16
				t = t[1:]
			}
			n, err := strconv.ParseInt(t, base, 32)
			if err == nil && n > 0 && n <= 0x10ffff && !(n >= 0xd800 && n <= 0xdfff) {
				return string(rune(n))
			}
			return match
		}
		return strings.ReplaceAll(html.UnescapeString("&"+key+";"), "\u00a0", " ")
	})
}

func videoURL(s string, short bool) bool {
	u, err := url.Parse(s)
	if err != nil || u.User != nil || u.Port() != "" || (u.Scheme != "https" && u.Scheme != "http") {
		return false
	}
	switch u.Hostname() {
	case "video.weibo.com":
		return u.Path == "/show" && videoID.MatchString(u.Query().Get("fid"))
	case "weibo.com":
		id, ok := strings.CutPrefix(strings.TrimSuffix(u.Path, "/"), "/tv/show/")
		return ok && videoID.MatchString(id)
	case "t.cn":
		return short && u.RawQuery == "" && u.Fragment == "" && shortPath.MatchString(u.Path)
	}
	return false
}

func plain(v any) string {
	s := bounded(jsvalue.Trim(txt(v)), 20000)
	htmlText := scriptTags.ReplaceAllString(string(s), "")
	htmlText = linkTags.ReplaceAllStringFunc(htmlText, func(tag string) string {
		m := linkTags.FindStringSubmatch(tag)
		label := tags.ReplaceAllString(m[2], "")
		u := webURL(decodeEntities(m[1]), false)
		if u != "" {
			return label + " " + u
		}
		return label
	})
	htmlText = imgTags.ReplaceAllString(htmlText, "$1")
	return jsvalue.Trim(decodeEntities(tags.ReplaceAllString(brTags.ReplaceAllString(htmlText, "\n"), "")))
}

func put(o object, k, v string) {
	if v != "" {
		o[k] = v
	}
}

func addUnique(out []string, v string, limit int) []string {
	if v != "" && len(out) < limit && !slices.Contains(out, v) {
		return append(out, v)
	}
	return out
}

func pictures(o object, sticker bool) []string {
	var items []any
	switch v := first(o, "pic_infos", "pics", "images").(type) {
	case []any:
		items = v
	case map[string]any:
		for _, k := range pgKeys(v) {
			items = append(items, v[k])
		}
	}
	out := []string{}
	for _, v := range items[:min(18, len(items))] {
		u := webURL(v, false)
		if m := obj(v); m != nil {
			u = firstURL(m, false, "original_pic", "original", "large", "bmiddle_pic", "url", "thumbnail_pic")
		}
		out = addUnique(out, u, 18)
	}
	out = addUnique(out, firstURL(o, false, "original_pic", "bmiddle_pic", "thumbnail_pic"), 18)
	existing := strings.Join(out, " ")
	ids, _ := o["pic_ids"].([]any)
	for _, v := range ids[:min(18, len(ids))] {
		id := txt(v)
		if picID.MatchString(id) && !strings.Contains(existing, id) {
			ext := ".jpg"
			if sticker {
				ext = ".gif"
			}
			out = addUnique(out, "https://wx1.sinaimg.cn/large/"+id+ext, 18)
		}
	}
	return out
}

func author(o object) object {
	name := bounded(jsvalue.Trim(txt(first(o, "screen_name", "name"))), 160)
	if name == "" {
		return nil
	}
	a := object{"name": name}
	id := scalarID(first(o, "idstr", "id"))
	u := webURL(o["profile_url"], false)
	if allDigits(id) {
		u = "https://weibo.com/u/" + id
	}
	put(a, "url", u)
	put(a, "avatarUrl", firstURL(o, false, "avatar_large", "profile_image_url", "avatar_hd"))
	return a
}

func scalarID(v any) string {
	switch n := v.(type) {
	case string:
		return n
	case float64:
		return string(jsonBytes(n))
	}
	return ""
}

func postID(v any) string {
	var id string
	switch value := v.(type) {
	case string:
		id = bounded(jsvalue.Trim(value), 80)
	case float64:
		if math.Trunc(value) != value || math.Abs(value) > 9007199254740991 {
			return ""
		}
		id = scalarID(value)
	}
	if !safeIdentifier.MatchString(id) {
		return ""
	}
	return id
}
func firstObject(o object, keys []string) object {
	for _, key := range keys {
		if value := obj(o[key]); value != nil {
			return value
		}
	}
	return nil
}

func allDigits(s string) bool { return s != "" && strings.Trim(s, "0123456789") == "" }
func post(o object, depth int) object {
	long := first(o, "long_text", "long_text_content")
	if v := obj(o["longText"]); v != nil {
		long = v["longTextContent"]
	}
	body := plain(long)
	if body == "" {
		body = plain(first(o, "text_raw", "text", "content"))
	}
	m := object{"text": body}
	u := firstURL(o, false, "url", "page_url")
	if mid := postID(first(o, "mid", "idstr", "id")); u == "" && mid != "" {
		u = "https://weibo.com/detail/" + mid
	}
	put(m, "url", u)
	if a := author(obj(o["user"])); a != nil {
		m["author"] = a
	}
	if imgs := pictures(o, false); len(imgs) > 0 {
		m["images"] = imgs
	}
	page := obj(o["page_info"])
	media := obj(page["media_info"])
	if media == nil {
		media = obj(o["media_info"])
	}
	if media == nil {
		media = o
	}
	put(m, "videoUrl", firstURL(media, false, "stream_url_hd", "stream_url", "mp4_720p_mp4", "mp4_hd_url", "mp4_sd_url", "video_url"))
	put(m, "thumbnailUrl", firstURL(page, false, "page_pic", "cover_url", "pic_url"))
	if u := firstURL(page, false, "page_url", "url"); videoURL(u, false) {
		m["videoPageUrl"] = u
	} else {
		hasVideo := page["object_type"] == "video"
		ids, _ := o["biz_ids"].([]any)
		for _, id := range ids {
			if scalarID(id) == "230444" {
				hasVideo = true
			}
		}
		for _, u := range textLinks.FindAllString(body, -1) {
			if videoURL(u, hasVideo) {
				m["videoPageUrl"] = u
				break
			}
		}
	}
	if (o["truncated"] == true || o["isLongText"] == true) && plain(long) == "" || units(txt(first(o, "text_raw", "text", "content"))) > 20000 && plain(long) == "" || units(txt(long)) > 20000 {
		m["truncated"] = true
	}
	if child := obj(first(o, "retweeted_status", "retweet", "forward", "forward_info")); depth < 3 && child != nil {
		m["quotedPost"] = post(child, depth+1)
	}
	return m
}

var safeIdentifier = regexp.MustCompile(`^[A-Za-z0-9]+$`)

func pgKeys(o object) []string {
	keys := make([]string, 0, len(o))
	for k := range o {
		keys = append(keys, k)
	}
	sort.Slice(keys, func(i, j int) bool {
		a, b := keys[i], keys[j]
		av, ae := strconv.ParseUint(a, 10, 32)
		bv, be := strconv.ParseUint(b, 10, 32)
		ai := ae == nil && av < math.MaxUint32 && strconv.FormatUint(av, 10) == a
		bi := be == nil && bv < math.MaxUint32 && strconv.FormatUint(bv, 10) == b
		if ai && bi {
			return av < bv
		}
		if ai != bi {
			return ai
		}
		if len(a) != len(b) {
			return len(a) < len(b)
		}
		return a < b
	})
	return keys
}

func number(v any) (float64, bool) {
	if v == nil {
		return 0, false
	}
	n, err := strconv.ParseFloat(jsvalue.Trim(fmt.Sprint(v)), 64)
	return n, err == nil && !math.IsInf(n, 0) && !math.IsNaN(n)
}

func linked(raw object) []object {
	out := []object{}
	items, _ := raw["url_objects"].([]any)
	for _, v := range items {
		if o := obj(v); len(o) > 0 {
			out = append(out, o)
		}
	}
	return out
}

func isPacket(o object) bool {
	for _, k := range []string{"red_envelope", "redpacket", "red_packet"} {
		if obj(o[k]) != nil {
			return true
		}
	}
	for _, v := range linked(o) {
		for i := 0; i < 4 && v != nil; i++ {
			if slices.Contains([]string{"red_envelope", "redpacket", "red_packet"}, txt(v["object_type"])) {
				return true
			}
			v = obj(v["object"])
		}
	}
	return false
}

func metadata(kind string, raw object) object {
	if raw == nil {
		return nil
	}
	o, l := raw, raw
	links := linked(raw)
	share := len(links) > 0 && !isPacket(raw)
	if share && (kind == "card" || kind == "red_envelope") {
		o, l = links[0], links[0]
	}
	wrappers := map[string][]string{"location": {"location", "location_info", "poi"}, "card": {"card_info", "cardInfo", "page_info", "pageInfo", "template_card"}, "forward": {"forward", "forward_info", "retweeted_status", "retweet"}, "red_envelope": {"red_envelope", "redpacket", "red_packet"}}
	if wrap := firstObject(raw, wrappers[kind]); wrap != nil {
		o = wrap
	} else {
		if status := obj(o["status"]); status != nil && slices.Contains([]string{"url", "card", "red_envelope"}, kind) {
			o = status
		}
		for i := 0; i < 3 && obj(o["object"]) != nil; i++ {
			o = obj(o["object"])
		}
	}
	link := firstURL(l, false, "url_ori", "url_long", "target_url", "url", "page_url")
	if link == "" {
		link = firstURL(obj(l["info"]), false, "url_long", "url")
	}
	m := object{}
	a := author(obj(o["user"]))
	profile := firstURL(o, false, "url_ori", "url_long", "target_url", "url", "page_url")
	if profile == "" {
		profile = link
	}
	target, _ := url.Parse(profile)
	by, _ := url.Parse(txt(a["url"]))
	if a != nil && target != nil && by != nil && strings.TrimPrefix(target.Hostname(), "www.") == "weibo.com" && strings.TrimSuffix(target.Path, "/") == strings.TrimSuffix(by.Path, "/") && o["mid"] == nil && o["text"] == nil && o["status"] == nil {
		m = object{"kind": "profile", "title": a["name"], "author": a, "targetUrl": a["url"]}
		put(m, "thumbnailUrl", txt(a["avatarUrl"]))
		put(m, "description", plain(obj(o["user"])["description"]))
	} else if (kind == "weibo_status" || kind == "forward" || obj(l["status"]) != nil || o["object_type"] == "status") && first(o, "mid", "idstr", "user") != nil {
		m = post(o, 0)
		m["kind"] = "post"
		put(m, "targetUrl", txt(m["url"]))
		delete(m, "url")
	} else {
		put(m, "title", plain(first(o, "title", "title_main", "display_name", "gif_name")))
		put(m, "text", plain(first(o, "text_raw", "text", "content", "gif_name")))
		put(m, "description", plain(first(o, "description", "desc", "summary", "address", "location_address")))
		u := firstURL(o, true, "target_url", "page_url", "url_long", "url_ori", "url", "scheme")
		if u == "" {
			u = link
		}
		if u == "" && kind == "red_envelope" {
			u = webURL(o["content"], false)
		}
		put(m, "targetUrl", u)
		put(m, "thumbnailUrl", firstURL(o, false, "page_pic", "cover_url", "coverUrl", "pic_url", "image_url", "imageUrl", "image", "content_image", "thumbnail_pic"))
		if videoURL(u, o["object_type"] == "video") {
			m["videoPageUrl"] = u
		}
		sticker := first(o, "emoticon_type", "gif_name") != nil
		if imgs := pictures(o, sticker); len(imgs) > 0 {
			m["images"] = imgs
		}
		if !slices.Contains([]string{"fid", "image", "image_pid", "audio", "video", "file"}, kind) {
			lat, ok := number(first(o, "latitude", "lat"))
			lon, ok2 := number(first(o, "longitude", "lng", "lon"))
			if ok && ok2 && math.Abs(lat) <= 90 && math.Abs(lon) <= 180 {
				loc := object{"latitude": lat, "longitude": lon}
				put(loc, "address", txt(m["description"]))
				m["location"] = loc
			}
			switch {
			case slices.Contains([]string{"red_envelope", "redpacket", "red_packet"}, txt(o["object_type"])):
				m["kind"] = "red_envelope"
			case sticker:
				m["kind"] = "sticker"
			case m["location"] != nil:
				m["kind"] = "location"
			case kind == "card" || share || (txt(o["object_type"]) != "" && o["object_type"] != "status") || (obj(l["info"]) != nil && link != ""):
				m["kind"] = "card"
			case kind == "red_envelope":
				m["kind"] = kind
			}
		}
		if n, ok := number(first(o, "duration", "audio_duration", "video_duration")); ok && n >= 0 {
			m["durationSeconds"] = n
		}
		if n, ok := number(first(o, "size", "file_size", "filesize")); ok && n >= 0 {
			m["sizeBytes"] = n
		}
	}
	if m["kind"] != nil {
		var aliases []string
		for _, rec := range []object{l, obj(l["info"])} {
			for _, key := range []string{"url_short", "url_long", "url_ori", "target_url", "url", "page_url"} {
				if u := webURL(rec[key], false); u != txt(m["targetUrl"]) {
					aliases = addUnique(aliases, u, 8)
				}
			}
		}
		if len(aliases) > 0 {
			m["urlAliases"] = aliases
		}
	}
	return m
}
