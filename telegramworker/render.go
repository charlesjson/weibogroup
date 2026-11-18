package main

import (
	"encoding/json"
	"errors"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"
)

var htmlEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
var placeholder = regexp.MustCompile(`\{\{\s*(keywords|sender|group|time|content)\s*\}\}`)

func truncate(s string, n int) string {
	units := utf16.Encode([]rune(s))
	if len(units) <= n {
		return s
	}
	return string(utf16.Decode(units[:n-1])) + "…"
}
func renderAlert(raw, template, locale string, zone *time.Location) (string, error) {
	var data map[string]json.RawMessage
	if json.Unmarshal([]byte(raw), &data) != nil || data == nil {
		return "", errors.New("malformed alert payload")
	}
	str := func(k string) string { var s string; _ = json.Unmarshal(data[k], &s); return s }
	var keywords []string
	_ = json.Unmarshal(data["matchedKeywords"], &keywords)
	for i, k := range keywords {
		keywords[i] = "#" + k
	}
	now := time.Now().Unix()
	if len(data["messageTime"]) > 0 && string(data["messageTime"]) != "null" {
		_ = json.Unmarshal(data["messageTime"], &now)
	}
	unknown, senderLabel, groupLabel, timeLabel := "未知", "发送者：", "群组：", "时间："
	if locale == "en" {
		unknown, senderLabel, groupLabel, timeLabel = "Unknown", "Sender:", "Group:", "Time:"
	}
	sender, group := str("senderName"), str("groupName")
	if sender == "" {
		sender = unknown
	}
	if group == "" {
		group = unknown
	}
	fields := map[string]string{"sender": htmlEscaper.Replace(sender), "group": htmlEscaper.Replace(group), "keywords": htmlEscaper.Replace(strings.Join(keywords, " ")), "content": htmlEscaper.Replace(truncate(str("content"), 200)), "time": time.Unix(now, 0).In(zone).Format("2006-01-02 15:04:05")}
	if strings.TrimSpace(template) == "" {
		template = "🔔 <b>{{keywords}}</b>\n\n<b>" + senderLabel + "</b>{{sender}}\n<b>" + groupLabel + "</b>{{group}}\n<b>" + timeLabel + "</b>{{time}}\n\n{{content}}"
	}
	return placeholder.ReplaceAllStringFunc(strings.TrimSpace(template), func(s string) string { return fields[placeholder.FindStringSubmatch(s)[1]] }), nil
}
