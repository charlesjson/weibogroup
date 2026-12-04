package viewer

import (
	"bytes"
	"fmt"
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

const keyTable = `jsonb_to_recordset($2::jsonb) k("accountId" text,"groupId" text,"messageId" text,"assetType" text,"assetKey" text)`

func (s *Server) assets(r *request, keys any, exact bool) ([]object, error) {
	deleted := "0"
	if r.includeDeleted {
		deleted = "1"
	}
	where := ""
	if exact {
		where = ` and k."assetType"=ma.asset_type and k."assetKey"=ma.asset_key`
	}
	rows, err := s.rows(r.Context(), `select ma.account_id "accountId",ma.group_id "groupId",ma.message_id "messageId",ma.asset_type "assetType",ma.asset_key "assetKey",ma.url,ma.title,ma.raw_json "rawJson" from message_assets ma join accounts a on a.account_id=ma.account_id join messages m on m.account_id=ma.account_id and m.group_id=ma.group_id and m.message_id=ma.message_id where a.owner_user_id=$1 and m.is_deleted=`+deleted+` and exists(select 1 from `+keyTable+` where (ma.account_id,ma.group_id,ma.message_id)=(k."accountId",k."groupId",k."messageId")`+where+`) order by ma.asset_type,ma.id`, r.owner, string(jsonBytes(keys)))
	if err != nil {
		return nil, err
	}
	out := []object{}
	for _, a := range rows {
		raw := obj(a["rawJson"])
		delete(a, "rawJson")
		kind := txt(a["assetType"])
		_, name := raw["screen_name"].(string)
		if slices.Contains([]string{"url", "scheme", "image", "location"}, kind) && first(raw, "id", "idstr") != nil && name && first(raw, "mid", "text", "object_type") == nil {
			continue
		}
		if m := metadata(kind, raw); len(m) > 0 {
			a["metadata"] = m
		}
		out = append(out, a)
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
	assets, err := s.assets(r, keys, false)
	if err != nil {
		return err
	}
	grouped := map[messageKey][]object{}
	for _, a := range assets {
		k := key(a)
		grouped[k] = append(grouped[k], a)
	}
	for i, row := range rows {
		items := grouped[keys[i]]
		if items == nil {
			items = []object{}
		}
		links := linked(obj(row["rawJson"]))
		for _, a := range items {
			m := obj(a["metadata"])
			if m["kind"] == nil || m["targetUrl"] == nil {
				continue
			}
			aliases, _ := m["urlAliases"].([]string)
			for _, l := range links[:min(len(links), 32)] {
				v := metadata("url", l)
				url := txt(v["targetUrl"])
				other, _ := v["urlAliases"].([]string)
				if m["kind"] != v["kind"] || url == "" || !(m["targetUrl"] == url || slices.Contains(other, txt(m["targetUrl"]))) {
					continue
				}
				for _, u := range append([]string{url}, other...) {
					if u != m["targetUrl"] {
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
	rows, err := s.rows(r.Context(), "select "+messageFields+messageFrom+` left join groups g on g.account_id=m.account_id and g.group_id=m.group_id where a.owner_user_id=$1 and m.is_deleted=0 and exists(select 1 from `+keyTable+` where (m.account_id,m.group_id,m.message_id)=(k."accountId",k."groupId",k."messageId"))`, r.owner, string(jsonBytes(keys)))
	if err != nil {
		return nil, nil, err
	}
	if err = s.hydrate(r, rows, raw); err != nil {
		return nil, nil, err
	}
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
