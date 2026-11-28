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
var discordEscaper = strings.NewReplacer(`\`, `\\`, `*`, `\*`, `_`, `\_`, "`", "\\`", `~`, `\~`, `|`, `\|`, `>`, `\>`)
var placeholder = regexp.MustCompile(`\{\{\s*(keywords|sender|group|time|content)\s*\}\}`)

func truncate(s string, n int) string {
	units := utf16.Encode([]rune(s))
	if len(units) <= n {
		return s
	}
	return string(utf16.Decode(units[:n-1])) + "…"
}

func parseAlertPayload(raw, locale string, zone *time.Location) (keywords, sender, group, when, content string, err error) {
	var data map[string]json.RawMessage
	if json.Unmarshal([]byte(raw), &data) != nil || data == nil {
		return "", "", "", "", "", errors.New("malformed alert payload")
	}
	str := func(k string) string { var s string; _ = json.Unmarshal(data[k], &s); return s }
	var kws []string
	_ = json.Unmarshal(data["matchedKeywords"], &kws)
	for i, k := range kws {
		kws[i] = "#" + k
	}
	now := time.Now().Unix()
	if len(data["messageTime"]) > 0 && string(data["messageTime"]) != "null" {
		_ = json.Unmarshal(data["messageTime"], &now)
	}
	unknown := "未知"
	if locale == "en" {
		unknown = "Unknown"
	}
	sender, group = str("senderName"), str("groupName")
	if sender == "" {
		sender = unknown
	}
	if group == "" {
		group = unknown
	}
	return strings.Join(kws, " "), sender, group, time.Unix(now, 0).In(zone).Format("2006-01-02 15:04:05"), str("content"), nil
}

func renderAlert(raw, template, locale string, zone *time.Location) (string, error) {
	keywords, sender, group, when, content, err := parseAlertPayload(raw, locale, zone)
	if err != nil {
		return "", err
	}
	senderLabel, groupLabel, timeLabel := "发送者：", "群组：", "时间："
	if locale == "en" {
		senderLabel, groupLabel, timeLabel = "Sender:", "Group:", "Time:"
	}
	fields := map[string]string{
		"sender":   htmlEscaper.Replace(sender),
		"group":    htmlEscaper.Replace(group),
		"keywords": htmlEscaper.Replace(keywords),
		"content":  htmlEscaper.Replace(truncate(content, 200)),
		"time":     when,
	}
	if strings.TrimSpace(template) == "" {
		template = "🔔 <b>{{keywords}}</b>\n\n<b>" + senderLabel + "</b>{{sender}}\n<b>" + groupLabel + "</b>{{group}}\n<b>" + timeLabel + "</b>{{time}}\n\n{{content}}"
	}
	return placeholder.ReplaceAllStringFunc(strings.TrimSpace(template), func(s string) string { return fields[placeholder.FindStringSubmatch(s)[1]] }), nil
}

func renderDiscordAlert(raw, template, locale string, zone *time.Location) (string, error) {
	keywords, sender, group, when, content, err := parseAlertPayload(raw, locale, zone)
	if err != nil {
		return "", err
	}
	senderLabel, groupLabel, timeLabel, senderMatch := "发送者：", "群组：", "时间：", "发送者匹配"
	if locale == "en" {
		senderLabel, groupLabel, timeLabel, senderMatch = "Sender:", "Group:", "Time:", "sender match"
	}
	trimmed := strings.TrimSpace(template)
	if trimmed == "" {
		kw := keywords
		if kw == "" {
			kw = senderMatch
		}
		text := strings.Join([]string{
			"🔔 " + discordEscaper.Replace(kw),
			"",
			senderLabel + discordEscaper.Replace(sender),
			groupLabel + discordEscaper.Replace(group),
			timeLabel + when,
			"",
			discordEscaper.Replace(truncate(content, 1200)),
		}, "\n")
		return truncate(text, 2000), nil
	}
	fields := map[string]string{
		"sender":   discordEscaper.Replace(sender),
		"group":    discordEscaper.Replace(group),
		"keywords": discordEscaper.Replace(keywords),
		"content":  discordEscaper.Replace(truncate(content, 1200)),
		"time":     when,
	}
	rendered := placeholder.ReplaceAllStringFunc(trimmed, func(s string) string { return fields[placeholder.FindStringSubmatch(s)[1]] })
	return truncate(rendered, 2000), nil
}
