package collector

import (
	"cmp"
	"encoding/json"
	"fmt"
	"math"
	"net/url"
	"regexp"
	"strconv"
	"strings"
)

const quoteSeparator = "」\n- - - - - - - - - - - - - - -\n"

var (
	senderPrefixRE     = regexp.MustCompile(`^@([^:：]{1,80})[:：]`)
	urlRE              = regexp.MustCompile(`https?://[^\s"'<>）)]+`)
	emojiTokenRE       = regexp.MustCompile(`\[/([A-Za-z0-9][A-Za-z0-9._-]{0,158}\.(?:png|gif))\]`)
	decimalIDRE        = regexp.MustCompile(`^[1-9][0-9]{0,29}$`)
	alphaNumLetterRE   = regexp.MustCompile(`(?i)[a-z]`)
	recallLangRE       = regexp.MustCompile(`(?i)(?:撤回[\s\S]{0,20}消息|\brecall(?:ed)?\b)`)
	lifecycleLangRE    = regexp.MustCompile(`(?:加入|退出|离开|移出|禁言|管理员|群主).*(?:群|成员|消息)`)
	videoExtRE         = regexp.MustCompile(`(?i)\.(?:mp4|webm|mov|m4v|flv)(?:$|[?#])`)
	audioExtRE                = regexp.MustCompile(`(?i)\.(?:mp3|aac|wav|m4a|ogg|oga|opus|amr)(?:$|[?#])`)
	canonicalVideoPathExtRE   = regexp.MustCompile(`(?i)\.(?:mp4|mov|m4v|flv|webm|m3u8)$`)
	imageAssetTypeSet         = map[string]bool{"fid": true, "image": true, "image_pid": true}
	identityFieldSet          = map[string]bool{"from_user": true, "to_user": true, "user": true, "author": true, "sender": true}
	variantFieldSet           = map[string]bool{"playback_list": true, "transcode_info": true}
	ephemeralMediaQueryParams = map[string]bool{
		"expires":              true,
		"ssig":                 true,
		"kid":                  true,
		"sign":                 true,
		"sig":                  true,
		"signature":            true,
		"auth_key":             true,
		"token":                true,
		"ts":                   true,
		"timestamp":            true,
		"t":                    true,
		"e":                    true,
		"h":                    true,
		"x-oss-expires":        true,
		"x-oss-signature":      true,
		"x-amz-expires":        true,
		"x-amz-signature":      true,
		"x-amz-date":           true,
		"x-amz-credential":     true,
		"x-amz-security-token": true,
	}
	mediaPlaceholders  = map[string]bool{"图片": true, "文件": true, "视频": true, "链接": true, "微博": true, "表情": true, "动画表情": true}
	systemNoticeCodes  = map[int]bool{322: true, 323: true, 324: true, 333: true, 335: true, 337: true, 338: true, 339: true, 344: true, 499: true}
	redEnvelopeObjType = map[string]bool{"redpacket": true, "red_packet": true, "red_envelope": true, "hongbao": true}
)

// IsMessageID validates a canonical positive decimal message/group ID string.
func IsMessageID(v any) bool {
	s := asStr(v)
	return decimalIDRE.MatchString(s)
}

// CompareMID compares two decimal message IDs numerically by length then lexicographic value.
func CompareMID(a, b string) int {
	a = strings.TrimLeft(strings.TrimSpace(a), "0")
	b = strings.TrimLeft(strings.TrimSpace(b), "0")
	if len(a) != len(b) {
		if len(a) < len(b) {
			return -1
		}
		return 1
	}
	return strings.Compare(a, b)
}

func IncrementMID(id string) string {
	b := []byte(id)
	for i := len(b) - 1; i >= 0; i-- {
		if b[i] < '9' {
			b[i]++
			return string(b)
		}
		b[i] = '0'
	}
	return "1" + string(b)
}

func asStr(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case json.Number:
		return string(x)
	case int:
		return strconv.Itoa(x)
	case int64:
		return strconv.FormatInt(x, 10)
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) || math.Trunc(x) != x {
			return ""
		}
		return strconv.FormatInt(int64(x), 10)
	default:
		return ""
	}
}

func asIntPtr(v any) *int {
	p := asInt64Ptr(v)
	if p == nil {
		return nil
	}
	n := int(*p)
	return &n
}

func asInt64Ptr(v any) *int64 {
	switch x := v.(type) {
	case int:
		n := int64(x)
		return &n
	case int64:
		return &x
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return nil
		}
		n := int64(math.Trunc(x))
		return &n
	case json.Number:
		if i, err := x.Int64(); err == nil {
			return &i
		}
	case string:
		if n, err := strconv.ParseInt(strings.TrimSpace(x), 10, 64); err == nil {
			return &n
		}
	}
	return nil
}

func ExtractMessageID(raw map[string]any) string {
	if s := asStr(raw["id"]); s != "" {
		return s
	}
	return asStr(raw["mid"])
}

func ExtractEmojiFilenames(text string) []string {
	if text == "" {
		return nil
	}
	matches := emojiTokenRE.FindAllStringSubmatch(text, -1)
	seen := make(map[string]struct{}, len(matches))
	var out []string
	for _, m := range matches {
		if len(m) < 2 || m[1] == "" {
			continue
		}
		if _, ok := seen[m[1]]; !ok {
			seen[m[1]] = struct{}{}
			out = append(out, m[1])
		}
	}
	return out
}

// ParseQuoteContent parses a message content string into a recursive quote tree.
func ParseQuoteContent(content string, depth ...int) *ParsedQuote {
	d := 0
	if len(depth) > 0 {
		d = depth[0]
	}
	if !strings.HasPrefix(content, "「") || d >= 10 {
		return nil
	}
	lastSep := strings.LastIndex(content, quoteSeparator)
	if lastSep <= 0 {
		return nil
	}
	quotedContent := content[len("「"):lastSep]
	reply := content[lastSep+len(quoteSeparator):]

	var sender *string
	remaining := quotedContent
	if m := senderPrefixRE.FindStringSubmatchIndex(quotedContent); m != nil {
		s := quotedContent[m[2]:m[3]]
		sender = &s
		remaining = quotedContent[m[1]:]
	}
	var nested *ParsedQuote
	if strings.HasPrefix(remaining, "「") {
		nested = ParseQuoteContent(remaining, d+1)
		if nested == nil && remaining != "" {
			nested = &ParsedQuote{Text: remaining}
		}
	} else if remaining != "" {
		nested = &ParsedQuote{Text: remaining}
	}
	return &ParsedQuote{
		Sender:        sender,
		Text:          reply,
		Nested:        nested,
		QuotedContent: remaining,
	}
}

func RecallTargetIDs(val any) []string {
	var rawList []any
	switch x := val.(type) {
	case []any:
		rawList = x
	case nil:
		return nil
	default:
		rawList = []any{x}
	}
	seen := make(map[string]struct{})
	var out []string
	for _, item := range rawList {
		if IsMessageID(item) {
			s := asStr(item)
			if _, ok := seen[s]; !ok {
				seen[s] = struct{}{}
				out = append(out, s)
			}
		}
	}
	return out
}

func IsRecallNotice(msgType *int, parts ...string) bool {
	if msgType == nil || (*msgType != 331 && *msgType != 344) {
		return false
	}
	for _, p := range parts {
		if recallLangRE.MatchString(p) {
			return true
		}
	}
	return false
}

func isFansGroupSender(senderUID, senderName, profileURL string) bool {
	return senderUID == "5394206608" || senderName == "粉丝群" || profileURL == "fansgroups"
}

func linkedObjects(raw map[string]any) []map[string]any {
	list, ok := raw["url_objects"].([]any)
	if !ok || len(list) == 0 {
		return nil
	}
	out := make([]map[string]any, 0, len(list))
	for _, entry := range list {
		if m, ok := entry.(map[string]any); ok && len(m) > 0 {
			out = append(out, m)
		}
	}
	return out
}

func hasRedEnvelopePayload(raw map[string]any) bool {
	if raw == nil {
		return false
	}
	for _, k := range []string{"red_envelope", "redpacket", "red_packet"} {
		if _, ok := raw[k].(map[string]any); ok {
			return true
		}
	}
	for _, item := range linkedObjects(raw) {
		cur := item
		for depth := 0; depth <= 3 && cur != nil; depth++ {
			if objType := strings.ToLower(asStr(cur["object_type"])); redEnvelopeObjType[objType] {
				return true
			}
			cur, _ = cur["object"].(map[string]any)
		}
	}
	return false
}

func hasLinkedSharePayload(raw map[string]any) bool {
	return len(linkedObjects(raw)) > 0 && !hasRedEnvelopePayload(raw)
}

func messageCategory(raw map[string]any, mediaType *int, msgType *int, subType *int) string {
	if mediaType != nil && *mediaType == 13 && hasLinkedSharePayload(raw) {
		return "card"
	}
	if mediaType != nil {
		switch *mediaType {
		case 1:
			return "image"
		case 4:
			return "audio"
		case 5:
			return "file"
		case 9:
			return "emoticon_card"
		case 10:
			return "video"
		case 11:
			return "link"
		case 13:
			return "red_envelope"
		case 14:
			return "weibo_status"
		case 15:
			return "animated_emoji"
		}
	}
	if subType != nil && *subType == 101 && msgType != nil && *msgType == 344 {
		return "recall"
	}
	if objType := strings.ToLower(asStr(raw["object_type"])); redEnvelopeObjType[objType] {
		return "red_envelope"
	}
	for _, k := range []string{"red_envelope", "redpacket", "red_packet"} {
		if _, ok := raw[k]; ok {
			return "red_envelope"
		}
	}
	if _, ok := raw["audio_url"]; ok {
		return "audio"
	}
	if _, ok := raw["voice_url"]; ok {
		return "audio"
	}
	if _, _, ok := extractCoordinates(raw); ok {
		return "location"
	}
	for _, k := range []string{"location", "location_info", "poi"} {
		if _, ok := raw[k]; ok {
			return "location"
		}
	}
	for _, k := range []string{"forward", "forward_info", "retweeted_status", "retweet"} {
		if _, ok := raw[k]; ok {
			return "forward"
		}
	}
	for _, k := range []string{"card_info", "cardInfo", "page_info", "pageInfo", "template_card"} {
		if _, ok := raw[k]; ok {
			return "card"
		}
	}
	return ""
}

// ClassifyMessage determines whether a message is a system notice or regular user message.
func ClassifyMessage(senderUID, senderName string, msgType, subType *int, content string, raw map[string]any) (isSystem bool, messageKind string) {
	fromUser, _ := raw["from_user"].(map[string]any)
	if senderUID == "" {
		senderUID = asStr(raw["from_uid"])
		if senderUID == "" && fromUser != nil {
			senderUID = asStr(fromUser["id"])
		}
	}
	if senderName == "" && fromUser != nil {
		senderName = asStr(fromUser["screen_name"])
		if senderName == "" {
			senderName = asStr(fromUser["name"])
		}
	}
	profileURL := ""
	if fromUser != nil {
		profileURL = asStr(fromUser["profile_url"])
	}
	fansBot := isFansGroupSender(senderUID, senderName, profileURL)
	template := asStr(raw["template"])
	contentTemplate := asStr(raw["content_template"])

	typeIsSystem := msgType != nil && systemNoticeCodes[*msgType]
	isRecall := IsRecallNotice(msgType, content, template, contentTemplate)
	if msgType != nil && *msgType == 331 {
		isRecall = true
	}
	hasLifecycle := lifecycleLangRE.MatchString(content) || lifecycleLangRE.MatchString(template) || lifecycleLangRE.MatchString(contentTemplate)

	if isRecall || (typeIsSystem && (template != "" || contentTemplate != "" || fansBot || fromUser == nil || hasLifecycle)) {
		hasRealSender := !fansBot && senderUID != "" && fromUser != nil
		if hasRealSender && msgType != nil && *msgType == 322 && !hasLifecycle && template == "" && contentTemplate == "" {
			return false, "user_message"
		}
		return true, "system_notice"
	}

	if fansBot && (template != "" || contentTemplate != "" || strings.Contains(content, "谨防诈骗") || (subType != nil && *subType == 104)) {
		return true, "system_notice"
	}
	return false, "user_message"
}

func navigableURL(v any) string {
	s := asStr(v)
	if s == "" {
		return ""
	}
	low := strings.ToLower(s)
	if strings.HasPrefix(low, "https://") || strings.HasPrefix(low, "http://") || strings.HasPrefix(low, "sinaweibo://") {
		return s
	}
	return ""
}

func firstNavigableURL(m map[string]any, keys ...string) string {
	for _, k := range keys {
		if u := navigableURL(m[k]); u != "" {
			return u
		}
	}
	return ""
}

func recordTitle(m map[string]any) string {
	for _, k := range []string{"title", "name", "description", "text_raw", "text"} {
		if s := asStr(m[k]); s != "" {
			return s
		}
	}
	return ""
}

func extractCoordinates(m map[string]any) (lat, lon float64, ok bool) {
	latVal, err1 := parseFiniteFloat(m["latitude"])
	lonVal, err2 := parseFiniteFloat(m["longitude"])
	if !err1 {
		latVal, err1 = parseFiniteFloat(m["lat"])
	}
	if !err2 {
		lonVal, err2 = parseFiniteFloat(m["lng"])
		if !err2 {
			lonVal, err2 = parseFiniteFloat(m["lon"])
		}
	}
	if err1 && err2 {
		return latVal, lonVal, true
	}
	return 0, 0, false
}

func parseFiniteFloat(v any) (float64, bool) {
	switch x := v.(type) {
	case float64:
		return x, !math.IsNaN(x) && !math.IsInf(x, 0)
	case int:
		return float64(x), true
	case int64:
		return float64(x), true
	case json.Number:
		f, err := x.Float64()
		return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
	case string:
		if s := strings.TrimSpace(x); s != "" {
			f, err := strconv.ParseFloat(s, 64)
			return f, err == nil && !math.IsNaN(f) && !math.IsInf(f, 0)
		}
	}
	return 0, false
}

func isWeiboMediaHost(host string) bool {
	for _, domain := range []string{"weibocdn.com", "weibocdn.cn", "sinaimg.cn", "weibo.com", "miaopai.com"} {
		if host == domain || strings.HasSuffix(host, "."+domain) {
			return true
		}
	}
	return false
}

func canonicalMediaAssetKey(rawURL string) string {
	trimmed := strings.TrimSpace(rawURL)
	if trimmed == "" {
		return ""
	}
	parsed, err := url.Parse(trimmed)
	if err != nil {
		return trimmed
	}
	scheme := strings.ToLower(parsed.Scheme)
	if scheme != "http" && scheme != "https" {
		return trimmed
	}
	host := strings.ToLower(parsed.Hostname())
	if host == "" {
		return trimmed
	}
	if port := parsed.Port(); port != "" {
		parsed.Host = host + ":" + port
	} else {
		parsed.Host = host
	}
	parsed.Scheme = "https"
	parsed.Fragment = ""

	q := parsed.Query()
	if isWeiboMediaHost(host) {
		if mediaID := strings.TrimSpace(q.Get("media_id")); mediaID != "" {
			return "weibo_media:" + mediaID
		}
		if livephoto := strings.TrimSpace(q.Get("livephoto")); livephoto != "" {
			return "weibo_livephoto:" + canonicalMediaAssetKey(livephoto)
		}
		if canonicalVideoPathExtRE.MatchString(parsed.Path) {
			parsed.RawQuery = ""
			return parsed.String()
		}
	}

	filtered := url.Values{}
	for k, vals := range q {
		if ephemeralMediaQueryParams[strings.ToLower(k)] {
			continue
		}
		filtered[k] = vals
	}
	parsed.RawQuery = filtered.Encode()
	return parsed.String()
}

// ExtractAssets extracts structured attachments, URLs, media, cards, and placeholders from raw message JSON.
func ExtractAssets(groupID, messageID string, raw map[string]any, includePlaceholders bool) []StoredAsset {
	assets := make(map[string]StoredAsset)
	var order []string
	add := func(a StoredAsset) {
		if a.AssetKey == "" {
			return
		}
		k := a.AssetType + ":" + a.AssetKey
		if _, exists := assets[k]; !exists {
			a.GroupID = groupID
			a.MessageID = messageID
			assets[k] = a
			order = append(order, k)
		}
	}

	mediaType := asIntPtr(raw["media_type"])
	msgType := asIntPtr(raw["type"])
	subType := asIntPtr(raw["sub_type"])
	cat := messageCategory(raw, mediaType, msgType, subType)
	rawBytes, _ := json.Marshal(raw)

	var topFIDs []any
	if list, ok := raw["fids"].([]any); ok {
		topFIDs = list
	}
	for _, f := range topFIDs {
		key := asStr(f)
		if key == "" {
			continue
		}
		if cat == "audio" {
			b, _ := json.Marshal(map[string]any{"fid": key, "mediaCategory": cat})
			add(StoredAsset{AssetType: "fid", AssetKey: key, Title: AudioFIDMarker, RawJSON: b})
		} else {
			b, _ := json.Marshal(map[string]any{"fid": key})
			add(StoredAsset{AssetType: "fid", AssetKey: key, RawJSON: b})
		}
	}
	if pids, ok := raw["pids"].([]any); ok {
		for _, p := range pids {
			key := asStr(p)
			if key == "" {
				continue
			}
			b, _ := json.Marshal(map[string]any{"pid": key})
			add(StoredAsset{AssetType: "image_pid", AssetKey: key, RawJSON: b})
		}
	}
	if content := asStr(raw["content"]); content != "" {
		for _, u := range urlRE.FindAllString(content, -1) {
			add(StoredAsset{AssetType: "content_url", AssetKey: u, URL: u, Title: u})
		}
	}
	if includePlaceholders && cat == "red_envelope" {
		title := asStr(raw["content"])
		if title == "" {
			title = "red envelope"
		}
		add(StoredAsset{AssetType: "red_envelope", AssetKey: messageID + ":red-envelope", Title: title, RawJSON: rawBytes})
	}

	const maxDepth = 32
	var visit func(v any, isRoot bool, depth int, parentKey, mediaHint string)
	visit = func(v any, isRoot bool, depth int, parentKey, mediaHint string) {
		if depth > maxDepth || v == nil {
			return
		}
		if arr, ok := v.([]any); ok {
			for _, item := range arr {
				visit(item, false, depth+1, parentKey, mediaHint)
			}
			return
		}
		m, ok := v.(map[string]any)
		if !ok {
			return
		}
		hint := mediaHint
		lowKey := strings.ToLower(parentKey)
		objType := asStr(m["object_type"])
		if lowKey == "voice" || lowKey == "audio" || lowKey == "audio_info" || lowKey == "voice_info" ||
			objType == "audio" || objType == "music" || objType == "voice" {
			hint = "audio"
		} else if lowKey == "video" || lowKey == "video_info" || objType == "video" {
			hint = "video"
		}

		var mb []byte
		marshalM := func() []byte {
			if mb == nil {
				mb, _ = json.Marshal(m)
			}
			return mb
		}

		pid := asStr(m["pid"])
		origPic := asStr(m["original_pic"])
		thumbPic := asStr(m["thumbnail_pic"])
		midPic := asStr(m["bmiddle_pic"])
		if (pid != "" && alphaNumLetterRE.MatchString(pid)) || origPic != "" || thumbPic != "" || midPic != "" {
			key := cmp.Or(pid, origPic, thumbPic, midPic)
			u := cmp.Or(origPic, midPic, thumbPic)
			add(StoredAsset{AssetType: "image", AssetKey: key, URL: u, Title: asStr(m["filename"]), RawJSON: marshalM()})
		}

		if imgURL := firstNavigableURL(m, "image_url", "imageUrl", "pic_url", "cover_url", "coverUrl"); imgURL != "" {
			add(StoredAsset{AssetType: "image", AssetKey: cmp.Or(pid, imgURL), URL: imgURL, Title: recordTitle(m), RawJSON: marshalM()})
		}

		genericPlay := firstNavigableURL(m, "play_url", "playUrl")
		playType := hint
		if genericPlay != "" {
			if videoExtRE.MatchString(genericPlay) {
				playType = "video"
			} else if audioExtRE.MatchString(genericPlay) {
				playType = "audio"
			}
		}

		audioURL := firstNavigableURL(m, "audio_url", "audioUrl", "voice_url", "voiceUrl")
		if audioURL == "" && playType == "audio" {
			audioURL = genericPlay
		}
		var audioFID string
		if cat == "audio" && (lowKey == "voice" || lowKey == "audio" || lowKey == "audio_info" || lowKey == "voice_info") {
			audioFID = cmp.Or(asStr(m["fid"]), asStr(m["fidstr"]))
		}
		if audioFID != "" {
			mbMap := make(map[string]any, len(m)+1)
			for k2, v2 := range m {
				mbMap[k2] = v2
			}
			mbMap["mediaCategory"] = cat
			ab, _ := json.Marshal(mbMap)
			add(StoredAsset{AssetType: "fid", AssetKey: audioFID, Title: AudioFIDMarker, RawJSON: ab})
		}
		if audioURL != "" && audioFID == "" && !(cat == "audio" && len(topFIDs) > 0) {
			add(StoredAsset{AssetType: "audio", AssetKey: canonicalMediaAssetKey(audioURL), URL: audioURL, Title: recordTitle(m), RawJSON: marshalM()})
		}

		videoURL := firstNavigableURL(m, "video_url", "videoUrl", "video_play_url", "videoPlayUrl", "mp4_720p_mp4", "mp4_hd_url", "stream_url_hd", "stream_url", "mp4_sd_url")
		if videoURL == "" && playType == "video" {
			videoURL = genericPlay
		}
		if videoURL != "" {
			add(StoredAsset{AssetType: "video", AssetKey: canonicalMediaAssetKey(videoURL), URL: videoURL, Title: recordTitle(m), RawJSON: marshalM()})
		}

		if fileURL := firstNavigableURL(m, "file_url", "fileUrl", "download_url", "downloadUrl"); fileURL != "" {
			add(StoredAsset{AssetType: "file", AssetKey: fileURL, URL: fileURL, Title: recordTitle(m), RawJSON: marshalM()})
		}
		if resolvedURL := firstNavigableURL(m, "url_long", "url_ori", "target_url", "page_url"); resolvedURL != "" {
			add(StoredAsset{AssetType: "url", AssetKey: resolvedURL, URL: resolvedURL, Title: recordTitle(m), RawJSON: marshalM()})
		}
		if lat, lon, okCoord := extractCoordinates(m); okCoord {
			locName := cmp.Or(recordTitle(m), asStr(m["address"]), asStr(m["location"]), "location")
			add(StoredAsset{
				AssetType: "location",
				AssetKey:  fmt.Sprintf("%g,%g:%s", lat, lon, locName),
				Title:     fmt.Sprintf("%s (%g, %g)", locName, lat, lon),
				RawJSON:   marshalM(),
			})
		}
		if scheme := navigableURL(m["scheme"]); scheme != "" {
			t := cmp.Or(asStr(m["value"]), asStr(m["title"]), asStr(m["name"]))
			add(StoredAsset{AssetType: "scheme", AssetKey: scheme, URL: scheme, Title: t, RawJSON: marshalM()})
		}
		if u := navigableURL(m["url"]); u != "" {
			t := cmp.Or(asStr(m["title"]), asStr(m["name"]), asStr(m["value"]))
			add(StoredAsset{AssetType: "url", AssetKey: u, URL: u, Title: t, RawJSON: marshalM()})
		}

		if !isRoot {
			if parentKey == "status" || parentKey == "url_objects" || parentKey == "object" || parentKey == "weibo_status" {
				sMid := cmp.Or(asStr(m["mid"]), asStr(m["idstr"]), asStr(m["status_id"]), asStr(m["id"]))
				if sMid != "" && (m["text"] != nil || m["text_raw"] != nil || m["created_at"] != nil) {
					t := cmp.Or(asStr(m["text_raw"]), asStr(m["text"]))
					add(StoredAsset{AssetType: "weibo_status", AssetKey: sMid, URL: "https://weibo.com/detail/" + sMid, Title: t, RawJSON: marshalM()})
				}
			}
		}

		for k2, nested := range m {
			if identityFieldSet[k2] || (videoURL != "" && variantFieldSet[k2]) {
				continue
			}
			visit(nested, false, depth+1, k2, hint)
		}
	}

	initHint := ""
	if cat == "audio" || cat == "video" {
		initHint = cat
	}
	visit(raw, true, 0, "", initHint)

	// Prefer fid over direct audio URL for voice messages so enrichment can populate filename.
	if cat == "audio" {
		hasFID := false
		for _, a := range assets {
			if a.AssetType == "fid" {
				hasFID = true
				break
			}
		}
		if hasFID {
			filtered := make([]string, 0, len(order))
			for _, k := range order {
				if assets[k].AssetType == "audio" {
					delete(assets, k)
					continue
				}
				filtered = append(filtered, k)
			}
			order = filtered
		}
	}

	if includePlaceholders {
		hasType := func(t string) bool {
			for _, a := range assets {
				if a.AssetType == t {
					return true
				}
			}
			return false
		}
		switch cat {
		case "location":
			if !hasType("location") {
				add(StoredAsset{AssetType: "location", AssetKey: messageID + ":location", Title: "location", RawJSON: rawBytes})
			}
		case "card":
			if !hasType("card") {
				add(StoredAsset{AssetType: "card", AssetKey: messageID + ":card", Title: "card", RawJSON: rawBytes})
			}
		case "forward":
			if !hasType("forward") {
				add(StoredAsset{AssetType: "forward", AssetKey: messageID + ":forward", Title: "forwarded message", RawJSON: rawBytes})
			}
		}
	}

	out := make([]StoredAsset, 0, len(order))
	for _, k := range order {
		out = append(out, assets[k])
	}
	return out
}

// HasPublicationMedia reports whether a push payload already contains downloadable/usable media.
func HasPublicationMedia(raw map[string]any) bool {
	assets := ExtractAssets(asStr(raw["gid"]), asStr(raw["id"]), raw, false)
	mt := asIntPtr(raw["media_type"])
	if mt != nil && *mt == 1 {
		for _, a := range assets {
			if imageAssetTypeSet[a.AssetType] {
				return true
			}
		}
		return false
	}
	return len(assets) > 0
}

// NormalizeMessage validates and converts a raw Weibo groupchat message into DB-ready rows.
func NormalizeMessage(accountID, groupID string, raw map[string]any) (*NormalizedMessage, error) {
	msgID := ExtractMessageID(raw)
	if !IsMessageID(msgID) {
		return nil, fmt.Errorf("message missing valid id")
	}
	fromUser, _ := raw["from_user"].(map[string]any)
	senderUID := asStr(raw["from_uid"])
	if senderUID == "" && fromUser != nil {
		senderUID = asStr(fromUser["idstr"])
		if senderUID == "" {
			senderUID = asStr(fromUser["id"])
		}
	}
	var senderName string
	if fromUser != nil {
		senderName = asStr(fromUser["screen_name"])
		if senderName == "" {
			senderName = asStr(fromUser["name"])
		}
	}
	var contentPtr *string
	if c, hasC := raw["content"]; hasC && c != nil {
		if str, ok := c.(string); ok {
			contentPtr = &str
		} else {
			return nil, fmt.Errorf("message %s has non-string content", msgID)
		}
	}
	msgType := asIntPtr(raw["type"])
	subType := asIntPtr(raw["sub_type"])
	mediaType := asIntPtr(raw["media_type"])
	recallStatus := asIntPtr(raw["recall_status"])
	msgTime := asInt64Ptr(raw["time"])

	var contentText string
	if contentPtr != nil {
		contentText = *contentPtr
	}
	isSys, msgKind := ClassifyMessage(senderUID, senderName, msgType, subType, contentText, raw)
	var quote *ParsedQuote
	if contentText != "" {
		quote = ParseQuoteContent(contentText)
	}
	rawBytes, err := json.Marshal(raw)
	if err != nil {
		return nil, err
	}

	assets := ExtractAssets(groupID, msgID, raw, true)
	for i := range assets {
		assets[i].AccountID = accountID
	}

	fidSet := make(map[string]struct{})
	var fids []string
	if list, ok := raw["fids"].([]any); ok {
		for _, f := range list {
			if s := asStr(f); s != "" {
				if _, ok := fidSet[s]; !ok {
					fidSet[s] = struct{}{}
					fids = append(fids, s)
				}
			}
		}
	}
	for _, a := range assets {
		if a.AssetType == "fid" {
			if _, ok := fidSet[a.AssetKey]; !ok {
				fidSet[a.AssetKey] = struct{}{}
				fids = append(fids, a.AssetKey)
			}
		}
	}

	var user *StoredUser
	if senderUID != "" {
		var uRaw []byte
		if fromUser != nil {
			uRaw, _ = json.Marshal(fromUser)
		} else {
			uRaw, _ = json.Marshal(map[string]any{"id": senderUID, "screen_name": senderName})
		}
		var profileURL, avatarURL string
		if fromUser != nil {
			profileURL = asStr(fromUser["profile_url"])
			avatarURL = asStr(fromUser["profile_image_url"])
			if avatarURL == "" {
				avatarURL = asStr(fromUser["avatar_large"])
			}
		}
		user = &StoredUser{
			AccountID:  accountID,
			UID:        senderUID,
			ScreenName: senderName,
			ProfileURL: profileURL,
			AvatarURL:  avatarURL,
			RawJSON:    uRaw,
		}
	}

	return &NormalizedMessage{
		User: user,
		Message: StoredMessage{
			AccountID:    accountID,
			GroupID:      groupID,
			MessageID:    msgID,
			MessageTime:  msgTime,
			SenderUID:    senderUID,
			SenderName:   senderName,
			Content:      contentPtr,
			MessageType:  msgType,
			SubType:      subType,
			MediaType:    mediaType,
			RecallStatus: recallStatus,
			IsSystem:     isSys,
			MessageKind:  msgKind,
			RawJSON:      rawBytes,
			RawObj:       raw,
			Quote:        quote,
		},
		Assets: assets,
		FIDs:   fids,
	}, nil
}

// ParseWeiboRawContent strips HTML tags safely from Weibo post bodies.
var htmlTagRE = regexp.MustCompile(`<[^>]+>`)

func PostTarget(input string) (mid string, canonURL string, shortURL string, ok bool) {
	u, err := url.Parse(strings.TrimSpace(input))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Port() != "" || u.User != nil {
		return "", "", "", false
	}
	host := strings.ToLower(u.Hostname())
	if host == "t.cn" {
		p := strings.TrimSuffix(u.Path, "/")
		if len(p) >= 2 && len(p) <= 33 && !strings.Contains(p[1:], "/") {
			return "", "", "https://t.cn" + p, true
		}
		return "", "", "", false
	}
	switch host {
	case "weibo.com", "www.weibo.com", "m.weibo.cn", "m.weibo.com":
	default:
		return "", "", "", false
	}
	parts := strings.Split(strings.Trim(u.Path, "/"), "/")
	if len(parts) == 2 && (parts[0] == "status" || parts[0] == "detail") {
		seg := parts[1]
		if IsMessageID(seg) && len(seg) <= 20 {
			return seg, "https://weibo.com/detail/" + seg, "", true
		}
		if m := bidMID(seg); m != "" {
			return m, "https://weibo.com/detail/" + m, "", true
		}
	}
	if len(parts) == 2 && IsMessageID(parts[0]) && len(parts[0]) <= 20 {
		if m := bidMID(parts[1]); m != "" {
			return m, "https://weibo.com/detail/" + m, "", true
		}
	}
	return "", "", "", false
}
