package msgtype

import (
	"encoding/json"
	"strings"
)

var redEnvelopeObjectTypes = map[string]bool{
	"redpacket":    true,
	"red_packet":   true,
	"red_envelope": true,
	"hongbao":      true,
}

func asStr(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case json.Number:
		return x.String()
	}
	return ""
}

// IsRedEnvelopeContent reports whether message text is a known Weibo red-envelope placeholder.
func IsRedEnvelopeContent(content string) bool {
	switch strings.TrimSpace(content) {
	case "收到红包消息，请在手机上查看", "发出红包消息，请在手机上查看", "[红包]":
		return true
	}
	return false
}

// LinkedObjects returns non-empty map entries from raw["url_objects"].
func LinkedObjects(raw map[string]any) []map[string]any {
	if raw == nil {
		return nil
	}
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

func hasRedEnvelopeCardHint(item map[string]any) bool {
	if item == nil {
		return false
	}
	info, _ := item["info"].(map[string]any)
	o1, _ := item["object"].(map[string]any)
	o2, _ := o1["object"].(map[string]any)
	for _, m := range []map[string]any{item, info, o1, o2} {
		if m == nil {
			continue
		}
		for _, k := range []string{"page_pic", "pic_url", "image_url", "cover_url"} {
			if strings.Contains(strings.ToLower(asStr(m[k])), "/red_envelope/") {
				return true
			}
		}
		for _, k := range []string{"scheme", "url_ori", "url_long", "target_url"} {
			if strings.HasPrefix(strings.ToLower(asStr(m[k])), "sinaweibo://redpacket") {
				return true
			}
		}
		for _, k := range []string{"description", "summary"} {
			if strings.HasSuffix(asStr(m[k]), "的红包") {
				return true
			}
		}
		if img, ok := m["image"].(map[string]any); ok {
			if strings.Contains(strings.ToLower(asStr(img["url"])), "/red_envelope/") {
				return true
			}
		}
	}
	return false
}

func isTruthyRedEnvelopeFlag(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case int:
		return x == 1
	case int64:
		return x == 1
	case float64:
		return x == 1
	case json.Number:
		return strings.TrimSpace(x.String()) == "1"
	case string:
		s := strings.ToLower(strings.TrimSpace(x))
		return s == "1" || s == "true"
	}
	return false
}

// HasRedEnvelopePayload inspects raw Weibo JSON for explicit or card-level red-envelope markers.
// Object-chain inspection stays strictly bounded to 0..3 nested "object" hops and never crosses "status".
func HasRedEnvelopePayload(raw map[string]any) bool {
	if raw == nil {
		return false
	}
	for _, k := range []string{"red_envelope", "redpacket", "red_packet"} {
		if _, ok := raw[k].(map[string]any); ok {
			return true
		}
	}
	if isTruthyRedEnvelopeFlag(raw["is_redenvelope"]) || isTruthyRedEnvelopeFlag(raw["is_red_envelope"]) {
		return true
	}
	if objType := strings.ToLower(asStr(raw["object_type"])); redEnvelopeObjectTypes[objType] {
		return true
	}
	for _, item := range LinkedObjects(raw) {
		cur := item
		for depth := 0; depth <= 3 && cur != nil; depth++ {
			if objType := strings.ToLower(asStr(cur["object_type"])); redEnvelopeObjectTypes[objType] {
				return true
			}
			cur, _ = cur["object"].(map[string]any)
		}
		if hasRedEnvelopeCardHint(item) {
			return true
		}
	}
	return false
}

func effectiveText(raw map[string]any, content string) string {
	if s := strings.TrimSpace(content); s != "" {
		return s
	}
	if raw == nil {
		return ""
	}
	if s := asStr(raw["content"]); s != "" {
		return s
	}
	return asStr(raw["text"])
}

// HasLinkedSharePayload reports whether raw has non-empty url_objects that represent a regular share card rather than a red envelope.
func HasLinkedSharePayload(raw map[string]any, content string) bool {
	return len(LinkedObjects(raw)) > 0 && !HasRedEnvelopePayload(raw) && !IsRedEnvelopeContent(effectiveText(raw, content))
}

// Classify computes the canonical message_types tags for a message row.
func Classify(
	mediaType, messageType, subType *int,
	isSystem, isRecalled int,
	messageKind, content string,
	raw map[string]any,
	hasAudioAsset bool,
) []string {
	_ = subType
	types := make([]string, 0, 4)
	seen := make(map[string]struct{}, 4)
	add := func(t string) {
		if _, ok := seen[t]; !ok {
			seen[t] = struct{}{}
			types = append(types, t)
		}
	}
	if mediaType != nil {
		switch *mediaType {
		case 1:
			add("image")
		case 4:
			add("audio")
		case 5:
			add("file")
		case 9, 15:
			add("emoticon")
		case 10:
			add("video")
		case 11:
			add("link")
		case 13:
			if HasLinkedSharePayload(raw, content) {
				add("link")
			} else {
				add("red_envelope")
			}
		case 14:
			add("weibo_status")
		}
	}
	if HasRedEnvelopePayload(raw) {
		add("red_envelope")
	}
	if hasAudioAsset || (raw != nil && (raw["audio_url"] != nil || raw["voice_url"] != nil)) {
		add("audio")
	}
	if isSystem == 1 || messageKind == "system_notice" {
		add("system")
	}
	if (messageType != nil && *messageType == 344) || isRecalled == 1 {
		add("recall")
	}
	if len(types) == 0 && (mediaType == nil || *mediaType == 0) {
		add("text")
	}
	return types
}

// ClassifyFromRawBytes decodes rawJSON (if non-empty) and classifies the message.
func ClassifyFromRawBytes(
	mediaType, messageType, subType *int,
	isSystem, isRecalled int,
	messageKind, content string,
	rawJSON []byte,
	hasAudioAsset bool,
) []string {
	var raw map[string]any
	if len(rawJSON) > 0 {
		dec := json.NewDecoder(strings.NewReader(string(rawJSON)))
		dec.UseNumber()
		_ = dec.Decode(&raw)
	}
	return Classify(mediaType, messageType, subType, isSystem, isRecalled, messageKind, content, raw, hasAudioAsset)
}

// HasNonText reports whether types contains any canonical tag other than "text".
func HasNonText(types []string) bool {
	for _, t := range types {
		if t != "text" {
			return true
		}
	}
	return false
}
