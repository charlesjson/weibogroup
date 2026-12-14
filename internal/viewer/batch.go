package viewer

import (
	"bytes"
	"encoding/json"
	"fmt"
	"maps"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"
)

type messageKey struct {
	Account string `json:"accountId"`
	Group   string `json:"groupId"`
	ID      string `json:"messageId"`
}

func key(o object) messageKey {
	return messageKey{txt(o["accountId"]), txt(o["groupId"]), txt(o["messageId"])}
}

type assetKey struct {
	messageKey
	Type, ID string
}

func assetID(o object) assetKey { return assetKey{key(o), txt(o["assetType"]), txt(o["assetKey"])} }

var (
	hevcTokenRE               = regexp.MustCompile(`(?i)(?:^|[^a-z0-9])(?:hevc|h\.?265|hev1|hvc1)(?:[^a-z0-9]|$)`)
	canonicalVideoPathExtRE   = regexp.MustCompile(`(?i)\.(?:mp4|mov|m4v|flv|webm|m3u8)$`)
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
)

func isWeiboMediaHost(host string) bool {
	for _, domain := range []string{"weibocdn.com", "weibocdn.cn", "sinaimg.cn", "weibo.com", "miaopai.com"} {
		if host == domain || strings.HasSuffix(host, "."+domain) {
			return true
		}
	}
	return false
}

func canonicalMediaURLKey(rawURL string) string {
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
			return "weibo_livephoto:" + canonicalMediaURLKey(livephoto)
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

func isHEVCVideoURL(rawURL string) bool {
	return rawURL != "" && hevcTokenRE.MatchString(rawURL)
}

func mediaURLExpires(rawURL string) int64 {
	parsed, err := url.Parse(strings.TrimSpace(rawURL))
	if err != nil {
		return 0
	}
	for k, vals := range parsed.Query() {
		if strings.EqualFold(k, "expires") && len(vals) > 0 {
			if exp, err := strconv.ParseInt(strings.TrimSpace(vals[0]), 10, 64); err == nil && exp > 0 {
				return exp
			}
		}
	}
	return 0
}

func shouldPreferMediaAsset(candidate, current object) bool {
	candURL := txt(candidate["url"])
	curURL := txt(current["url"])
	if txt(candidate["assetType"]) == "video" {
		candHEVC := isHEVCVideoURL(candURL)
		curHEVC := isHEVCVideoURL(curURL)
		if !candHEVC && curHEVC {
			return true
		}
		if candHEVC && !curHEVC {
			return false
		}
	}
	candExp := mediaURLExpires(candURL)
	curExp := mediaURLExpires(curURL)
	if candExp != curExp {
		return candExp > curExp
	}
	return true
}

func mergeMediaAssetFields(winner, loser object) {
	if txt(winner["title"]) == "" && txt(loser["title"]) != "" {
		winner["title"] = loser["title"]
	}
	lMeta := obj(loser["metadata"])
	if len(lMeta) == 0 {
		return
	}
	wMeta := obj(winner["metadata"])
	if wMeta == nil {
		winner["metadata"] = maps.Clone(lMeta)
		return
	}
	for _, field := range []string{"thumbnailUrl", "videoPageUrl", "durationSeconds", "sizeBytes"} {
		val, ok := lMeta[field]
		if !ok || val == nil {
			continue
		}
		if s, isStr := val.(string); isStr && strings.TrimSpace(s) == "" {
			continue
		}
		existing, hasExisting := wMeta[field]
		if !hasExisting || existing == nil {
			wMeta[field] = val
			continue
		}
		if s, isStr := existing.(string); isStr && strings.TrimSpace(s) == "" {
			wMeta[field] = val
		}
	}
}

func dedupeHydratedMediaAssets(items []object) []object {
	if len(items) <= 1 {
		return items
	}
	out := make([]object, 0, len(items))
	seen := make(map[string]int, len(items))
	for _, item := range items {
		assetType := txt(item["assetType"])
		rawURL := txt(item["url"])
		m := obj(item["metadata"])
		if (assetType != "video" && assetType != "audio") || rawURL == "" || (m != nil && m["kind"] != nil) {
			out = append(out, item)
			continue
		}
		k := assetType + ":" + canonicalMediaURLKey(rawURL)
		if idx, exists := seen[k]; exists {
			prev := out[idx]
			if shouldPreferMediaAsset(item, prev) {
				mergeMediaAssetFields(item, prev)
				out[idx] = item
			} else {
				mergeMediaAssetFields(prev, item)
			}
			continue
		}
		seen[k] = len(out)
		out = append(out, item)
	}
	return out
}

func (s *Server) assets(r *request, keys any, exact bool) ([]object, error) {
	return s.assetsQuery(r, keys, exact, false)
}

func (s *Server) assetsQuery(r *request, keys any, exact, verified bool) ([]object, error) {
	var tuples [][]any
	switch k := keys.(type) {
	case []messageKey:
		tuples = make([][]any, 0, len(k))
		for _, item := range k {
			tuples = append(tuples, []any{item.Account, item.Group, item.ID})
		}
	case []any:
		tuples = make([][]any, 0, len(k))
		for _, v := range k {
			o := obj(v)
			if exact {
				tuples = append(tuples, []any{txt(o["accountId"]), txt(o["groupId"]), txt(o["messageId"]), txt(o["assetType"]), txt(o["assetKey"])})
			} else {
				tuples = append(tuples, []any{txt(o["accountId"]), txt(o["groupId"]), txt(o["messageId"])})
			}
		}
	}
	if len(tuples) == 0 {
		return []object{}, nil
	}
	q := s.gdb(r.Context()).Table("message_assets AS ma")
	if !verified {
		deleted := 0
		if r.includeDeleted {
			deleted = 1
		}
		q = q.Joins("JOIN accounts AS a ON a.account_id = ma.account_id").
			Joins("JOIN messages AS m ON m.account_id = ma.account_id AND m.group_id = ma.group_id AND m.message_id = ma.message_id").
			Where("a.owner_user_id = ? AND m.is_deleted = ?", r.owner, deleted)
	}
	if exact {
		q = q.Where("(ma.account_id, ma.group_id, ma.message_id, ma.asset_type, ma.asset_key) IN ?", tuples)
	} else {
		q = q.Where("(ma.account_id, ma.group_id, ma.message_id) IN ?", tuples)
	}
	type assetRow struct {
		AccountID string  `gorm:"column:account_id"`
		GroupID   string  `gorm:"column:group_id"`
		MessageID string  `gorm:"column:message_id"`
		AssetType string  `gorm:"column:asset_type"`
		AssetKey  string  `gorm:"column:asset_key"`
		URL       *string `gorm:"column:url"`
		Title     *string `gorm:"column:title"`
		RawJSON   []byte  `gorm:"column:raw_json"`
	}
	var rows []assetRow
	if err := q.Select("ma.account_id, ma.group_id, ma.message_id, ma.asset_type, ma.asset_key, ma.url, ma.title, ma.raw_json").
		Order("ma.asset_type, ma.id").
		Scan(&rows).Error; err != nil {
		return nil, err
	}
	out := make([]object, 0, len(rows))
	for _, rRow := range rows {
		var raw object
		if len(rRow.RawJSON) > 0 {
			_ = json.Unmarshal(rRow.RawJSON, &raw)
		}
		_, name := raw["screen_name"].(string)
		if slices.Contains([]string{"url", "scheme", "image", "location"}, rRow.AssetType) && first(raw, "id", "idstr") != nil && name && first(raw, "mid", "text", "object_type") == nil {
			continue
		}
		item := object{
			"accountId": rRow.AccountID,
			"groupId":   rRow.GroupID,
			"messageId": rRow.MessageID,
			"assetType": rRow.AssetType,
			"assetKey":  rRow.AssetKey,
			"url":       ptrVal(rRow.URL),
			"title":     ptrVal(rRow.Title),
		}
		if m := metadata(rRow.AssetType, raw); len(m) > 0 {
			item["metadata"] = m
		}
		out = append(out, item)
	}
	return out, nil
}

func (s *Server) hydrate(r *request, rows []object, raw bool) error {
	if len(rows) == 0 {
		return nil
	}
	keys := make([]messageKey, len(rows))
	for i, row := range rows {
		keys[i] = key(row)
	}
	assets, err := s.assetsQuery(r, keys, false, true)
	if err != nil {
		return err
	}
	grouped := map[messageKey][]object{}
	for _, a := range assets {
		k := key(a)
		grouped[k] = append(grouped[k], a)
	}
	for i, row := range rows {
		items := dedupeHydratedMediaAssets(grouped[keys[i]])
		if items == nil {
			items = []object{}
		}
		type linkMetaEntry struct {
			kind    any
			url     string
			aliases []string
		}
		var linkMeta []linkMetaEntry
		linkMetaBuilt := false
		for _, a := range items {
			m := obj(a["metadata"])
			if m["kind"] == nil || m["targetUrl"] == nil {
				continue
			}
			if !linkMetaBuilt {
				linkMetaBuilt = true
				links := linked(obj(row["rawJson"]))
				n := min(len(links), 32)
				linkMeta = make([]linkMetaEntry, 0, n)
				for _, l := range links[:n] {
					v := metadata("url", l)
					u := txt(v["targetUrl"])
					if u == "" {
						continue
					}
					other, _ := v["urlAliases"].([]string)
					linkMeta = append(linkMeta, linkMetaEntry{kind: v["kind"], url: u, aliases: other})
				}
			}
			targetURL := txt(m["targetUrl"])
			aliases, _ := m["urlAliases"].([]string)
			for _, lm := range linkMeta {
				if m["kind"] != lm.kind || !(m["targetUrl"] == lm.url || slices.Contains(lm.aliases, targetURL)) {
					continue
				}
				if lm.url != targetURL {
					aliases = addUnique(aliases, lm.url, 8)
				}
				for _, u := range lm.aliases {
					if u != targetURL {
						aliases = addUnique(aliases, u, 8)
					}
				}
			}
			if len(aliases) > 0 {
				m["urlAliases"] = aliases
			}
		}
		row["assets"] = items
		if row["quote"] == nil {
			row["quote"] = parseQuote(txt(row["content"]), 0)
		}
		if !raw {
			delete(row, "rawJson")
		} else if row["rawJson"] == nil {
			row["rawJson"] = object{}
		}
	}
	return nil
}

func (s *Server) byKeys(r *request, keys []any, raw bool) ([]object, []any, error) {
	tuples := make([][]any, 0, len(keys))
	for _, v := range keys {
		k := key(obj(v))
		tuples = append(tuples, []any{k.Account, k.Group, k.ID})
	}
	if len(tuples) == 0 {
		return []object{}, []any{}, nil
	}
	rows, err := s.fetchMessagesByTuples(r, tuples, raw, "", nil)
	if err != nil {
		return nil, nil, err
	}
	removeScore(rows)
	by := map[messageKey]object{}
	for _, row := range rows {
		by[key(row)] = row
	}
	found := []object{}
	missing := []any{}
	for _, v := range keys {
		if row := by[key(obj(v))]; row != nil {
			found = append(found, row)
		} else {
			missing = append(missing, v)
		}
	}
	return found, missing, nil
}

func (s *Server) batch(r *request) (any, error) {
	keys := r.body["keys"].([]any)
	if strings.HasSuffix(r.URL.Path, "/assets/batch") {
		rows, err := s.assets(r, keys, true)
		if err != nil {
			return nil, err
		}
		by := map[assetKey]object{}
		for _, a := range rows {
			by[assetID(a)] = a
		}
		found := []object{}
		missing := []any{}
		for _, v := range keys {
			if a := by[assetID(obj(v))]; a != nil {
				found = append(found, a)
			} else {
				missing = append(missing, v)
			}
		}
		return object{"assets": found, "missing": missing}, nil
	}
	rows, missing, err := s.byKeys(r, keys, r.body["raw"] == true)
	return object{"messages": rows, "missing": missing}, err
}

// The messageJson part hashes the exact UTF-8 representation. Fastify emits
// required schema properties first; arbitrary stored JSON follows PG key order.
func orderedJSON(v any, keys []string) []byte {
	var buf bytes.Buffer
	switch value := v.(type) {
	case parsedQuote:
		return orderedJSON(object(value), []string{"sender", "text", "nested", "quotedContent"})
	case map[string]any:
		stored := keys == nil
		if keys == nil {
			keys = pgKeys(value)
		}
		buf.WriteByte('{')
		comma := false
		for _, k := range keys {
			item, ok := value[k]
			if !ok {
				continue
			}
			if comma {
				buf.WriteByte(',')
			}
			comma = true
			buf.Write(jsonBytes(k))
			buf.WriteByte(':')
			var inner []string
			if !stored {
				switch k {
				case "metadata":
					switch obj(item)["kind"] {
					case "post":
						inner = strings.Fields("kind text author images videoUrl thumbnailUrl videoPageUrl truncated quotedPost targetUrl urlAliases")
					case "profile":
						inner = strings.Fields("kind title targetUrl urlAliases author thumbnailUrl description")
					default:
						inner = strings.Fields("kind title text description targetUrl thumbnailUrl images urlAliases videoPageUrl location durationSeconds sizeBytes")
					}
				case "author":
					inner = strings.Fields("name url avatarUrl")
				case "quotedPost":
					inner = strings.Fields("text url author images videoUrl thumbnailUrl videoPageUrl truncated quotedPost")
				case "location":
					inner = strings.Fields("latitude longitude address")
				}
			}
			buf.Write(orderedJSON(item, inner))
		}
		buf.WriteByte('}')
	case []object:
		buf.WriteByte('[')
		for i, a := range value {
			if i > 0 {
				buf.WriteByte(',')
			}
			buf.Write(orderedJSON(a, []string{"accountId", "groupId", "messageId", "assetKey", "assetType", "url", "title", "metadata"}))
		}
		buf.WriteByte(']')
	case []any:
		buf.WriteByte('[')
		for i, a := range value {
			if i > 0 {
				buf.WriteByte(',')
			}
			buf.Write(orderedJSON(a, nil))
		}
		buf.WriteByte(']')
	default:
		return jsonBytes(v)
	}
	return buf.Bytes()
}

func (s *Server) part(r *request) (any, error) {
	q := r.q
	raw := q.Get("raw") == "true"
	field := q.Get("field")
	if field == "" {
		field = "content"
	}
	k := object{"accountId": q.Get("accountId"), "groupId": q.Get("groupId"), "messageId": q.Get("messageId")}
	rows, _, err := s.byKeys(r, []any{k}, raw)
	if err != nil {
		return nil, err
	}
	r.w.Header().Set("Cache-Control", "private, no-store")
	if len(rows) == 0 {
		return nil, apiError{404, "MESSAGE_NOT_FOUND", "Message unavailable"}
	}
	text := txt(rows[0]["content"])
	stale := apiError{409, "MESSAGE_PART_STALE", "Restart from the first part"}
	if h := q.Get("expectedContentHash"); h != "" && digest(text)[:16] != h {
		return nil, stale
	}
	if field == "messageJson" {
		text = string(orderedJSON(rows[0], strings.Fields("accountId groupId groupName messageId messageTime senderUid senderName senderAvatarUrl senderProfileUrl content messageType subType mediaType recallStatus isRecalled isSystem messageKind assets quote rawJson")))
	}
	version := digest(string(jsonBytes([]any{r.owner, k["accountId"], k["groupId"], k["messageId"], field, raw})) + text)[:24]
	start := 0
	if cursor := q.Get("cursor"); cursor != "" {
		v, n, _ := strings.Cut(cursor, "_")
		start, err = strconv.Atoi(n)
		if err != nil || v != version || start < 0 || start >= len(text) || !utf8.RuneStart(text[start]) {
			return nil, stale
		}
	}
	end := min(len(text), start+min(r.num("partBytes", 65536), 1<<20))
	for end < len(text) && !utf8.RuneStart(text[end]) {
		end--
	}
	var next any
	if end < len(text) {
		next = fmt.Sprintf("%s_%d", version, end)
	}
	return object{"messageKey": k, "field": field, "startByte": start, "endByte": end, "totalBytes": len(text), "text": text[start:end], "nextCursor": next}, nil
}
