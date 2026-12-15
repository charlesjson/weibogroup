package main

import (
	"encoding/json"
	"errors"
	"fmt"
	"html"
	"net/url"
	"regexp"
	"strings"
	"time"
	"unicode/utf16"
)

var htmlEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")
var discordEscaper = strings.NewReplacer(`\`, `\\`, `*`, `\*`, `_`, `\_`, "`", "\\`", `~`, `\~`, `|`, `\|`, `>`, `\>`)
var placeholder = regexp.MustCompile(`\{\{\s*(keywords|sender|group|time|content|messageType)\s*\}\}`)

func isEnglishLocale(locale string) bool {
	return strings.HasPrefix(strings.ToLower(strings.TrimSpace(locale)), "en")
}

func localizeText(locale, key string, values ...any) string {
	index := 0
	if isEnglishLocale(locale) {
		index = 1
	}
	result := texts[key][index]
	for i := 0; i+1 < len(values); i += 2 {
		result = strings.ReplaceAll(result, "{"+fmt.Sprint(values[i])+"}", fmt.Sprint(values[i+1]))
	}
	return result
}

func truncate(s string, n int) string {
	if len(s) <= n {
		return s
	}
	units := utf16.Encode([]rune(s))
	if len(units) <= n {
		return s
	}
	end := n - 1
	if end > 0 && units[end-1] >= 0xd800 && units[end-1] <= 0xdbff {
		end--
	}
	return string(utf16.Decode(units[:end])) + "…"
}

func isPublicViewerURL(base *url.URL) bool {
	if base == nil || base.Host == "" {
		return false
	}
	host := strings.ToLower(strings.TrimSpace(base.Hostname()))
	if host == "" || host == "localhost" || host == "127.0.0.1" || host == "::1" || host == "0.0.0.0" || strings.HasSuffix(host, ".localhost") {
		return false
	}
	return true
}

func viewerMessageURL(base *url.URL, accountID, groupID, messageID string) string {
	if !isPublicViewerURL(base) || accountID == "" || groupID == "" || messageID == "" {
		return ""
	}
	u := *base
	u.RawQuery = url.Values{
		"accountId": {accountID},
		"groupId":   {groupID},
		"messageId": {messageID},
	}.Encode()
	return u.String()
}

type alertMeta struct {
	AccountID    string
	GroupID      string
	MessageID    string
	RuleID       int
	Keywords     string
	MessageTypes []string
	Sender       string
	Group        string
	Content      string
}

type alertPayload struct {
	AccountID       string   `json:"accountId"`
	GroupID         string   `json:"groupId"`
	MessageID       string   `json:"messageId"`
	RuleID          int      `json:"ruleId"`
	RouteSource     string   `json:"routeSource"`
	MatchedKeywords []string `json:"matchedKeywords"`
	MessageTypes    []string `json:"messageTypes"`
	SenderName      string   `json:"senderName"`
	GroupName       string   `json:"groupName"`
	Content         string   `json:"content"`
	MessageTime     *int64   `json:"messageTime"`
}

func decodeAlertPayload(raw string) (alertPayload, error) {
	trimmed := strings.TrimSpace(raw)
	if len(trimmed) == 0 || trimmed[0] != '{' {
		return alertPayload{}, errors.New("malformed alert payload")
	}
	var p alertPayload
	if err := json.Unmarshal([]byte(trimmed), &p); err != nil {
		return alertPayload{}, errors.New("malformed alert payload")
	}
	return p, nil
}

func formatMatchedKeywords(kws []string) string {
	if len(kws) == 0 {
		return ""
	}
	var b strings.Builder
	for i, k := range kws {
		if i > 0 {
			b.WriteByte(' ')
		}
		b.WriteByte('#')
		b.WriteString(k)
	}
	return b.String()
}

var messageTypeLabels = map[string][2]string{
	"red_envelope": {"红包", "Red Envelope"},
	"image":        {"图片", "Image"},
	"video":        {"视频", "Video"},
	"file":         {"文件", "File"},
	"audio":        {"语音", "Audio"},
	"link":         {"链接/卡片", "Link"},
	"weibo_status": {"微博动态", "Weibo Post"},
	"emoticon":     {"表情", "Sticker"},
	"text":         {"文本", "Text"},
	"system":       {"系统消息", "System"},
	"recall":       {"撤回消息", "Recall"},
}

func messageTypeLabel(t, locale string) string {
	pair, ok := messageTypeLabels[strings.ToLower(strings.TrimSpace(t))]
	if !ok {
		return t
	}
	if isEnglishLocale(locale) {
		return pair[1]
	}
	return pair[0]
}

func formatMessageTypes(types []string, locale string, withHash bool) string {
	if len(types) == 0 {
		return ""
	}
	var b strings.Builder
	for i, t := range types {
		if i > 0 {
			if withHash {
				b.WriteByte(' ')
			} else {
				b.WriteString(", ")
			}
		}
		if withHash {
			b.WriteByte('#')
		}
		b.WriteString(messageTypeLabel(t, locale))
	}
	return b.String()
}

func parseAlertMeta(raw string) (alertMeta, error) {
	p, err := decodeAlertPayload(raw)
	if err != nil {
		return alertMeta{}, err
	}
	return alertMeta{
		AccountID:    p.AccountID,
		GroupID:      p.GroupID,
		MessageID:    p.MessageID,
		RuleID:       p.RuleID,
		Keywords:     formatMatchedKeywords(p.MatchedKeywords),
		MessageTypes: p.MessageTypes,
		Sender:       p.SenderName,
		Group:        p.GroupName,
		Content:      p.Content,
	}, nil
}

func parseAlertFields(raw, locale string, zone *time.Location) (meta alertMeta, sender, group, when string, err error) {
	p, err := decodeAlertPayload(raw)
	if err != nil {
		return alertMeta{}, "", "", "", err
	}
	ts := time.Now().Unix()
	if p.MessageTime != nil {
		ts = *p.MessageTime
	}
	unknown := "未知"
	if isEnglishLocale(locale) {
		unknown = "Unknown"
	}
	sender, group = p.SenderName, p.GroupName
	if sender == "" {
		sender = unknown
	}
	if group == "" {
		group = unknown
	}
	meta = alertMeta{
		AccountID:    p.AccountID,
		GroupID:      p.GroupID,
		MessageID:    p.MessageID,
		RuleID:       p.RuleID,
		Keywords:     formatMatchedKeywords(p.MatchedKeywords),
		MessageTypes: p.MessageTypes,
		Sender:       p.SenderName,
		Group:        p.GroupName,
		Content:      p.Content,
	}
	return meta, sender, group, time.Unix(ts, 0).In(zone).Format("2006-01-02 15:04:05"), nil
}

func renderAlert(raw, template, locale string, zone *time.Location) (string, error) {
	text, _, err := renderAlertWithLink(raw, template, locale, zone, nil)
	return text, err
}

func alertLabels(locale string) (senderLabel, groupLabel, timeLabel string) {
	if isEnglishLocale(locale) {
		return "Sender:", "Group:", "Time:"
	}
	return "发送者：", "群组：", "时间："
}

func renderAlertTemplate(tmpl string, meta alertMeta, sender, group, when, headerKeywords, messageTypeText, contentText string, maxContent int, escaper *strings.Replacer) string {
	fields := map[string]string{
		"sender":      escaper.Replace(sender),
		"group":       escaper.Replace(group),
		"keywords":    escaper.Replace(headerKeywords),
		"messageType": escaper.Replace(messageTypeText),
		"content":     escaper.Replace(truncate(contentText, maxContent)),
		"time":        when,
	}
	return placeholder.ReplaceAllStringFunc(tmpl, func(s string) string {
		return fields[strings.TrimSpace(s[2:len(s)-2])]
	})
}

func resolveAlertDisplayFields(meta alertMeta, template, locale string, discord bool) (trimmed, headerKeywords, messageTypeText, contentText string) {
	trimmed = strings.TrimSpace(template)
	messageTypeText = formatMessageTypes(meta.MessageTypes, locale, false)
	headerKeywords = meta.Keywords
	if trimmed == "" && headerKeywords == "" {
		if len(meta.MessageTypes) > 0 {
			headerKeywords = formatMessageTypes(meta.MessageTypes, locale, true)
		} else if discord {
			headerKeywords = "发送者匹配"
			if isEnglishLocale(locale) {
				headerKeywords = "sender match"
			}
		} else {
			headerKeywords = localizeText(locale, "telegram.alert.senderMatch")
		}
	}
	contentText = meta.Content
	if strings.TrimSpace(contentText) == "" && messageTypeText != "" {
		contentText = "[" + messageTypeText + "]"
	}
	return trimmed, headerKeywords, messageTypeText, contentText
}

func renderAlertWithLink(raw, template, locale string, zone *time.Location, base *url.URL) (string, alertMeta, error) {
	meta, sender, group, when, err := parseAlertFields(raw, locale, zone)
	if err != nil {
		return "", alertMeta{}, err
	}
	senderLabel, groupLabel, timeLabel := alertLabels(locale)
	trimmed, headerKeywords, messageTypeText, contentText := resolveAlertDisplayFields(meta, template, locale, false)
	if trimmed == "" {
		trimmed = "🔔 <b>{{keywords}}</b>\n\n<b>" + senderLabel + "</b>{{sender}}\n<b>" + groupLabel + "</b>{{group}}\n<b>" + timeLabel + "</b>{{time}}\n\n{{content}}"
	}
	rendered := renderAlertTemplate(trimmed, meta, sender, group, when, headerKeywords, messageTypeText, contentText, 900, htmlEscaper)
	if link := viewerMessageURL(base, meta.AccountID, meta.GroupID, meta.MessageID); link != "" {
		label := htmlEscaper.Replace(localizeText(locale, "telegram.alert.viewMessage"))
		rendered += fmt.Sprintf("\n\n<a href=\"%s\">%s</a>", html.EscapeString(link), label)
	}
	return rendered, meta, nil
}

func renderDiscordAlert(raw, template, locale string, zone *time.Location) (string, error) {
	meta, sender, group, when, err := parseAlertFields(raw, locale, zone)
	if err != nil {
		return "", err
	}
	senderLabel, groupLabel, timeLabel := alertLabels(locale)
	trimmed, headerKeywords, messageTypeText, contentText := resolveAlertDisplayFields(meta, template, locale, true)
	if trimmed == "" {
		trimmed = "🔔 {{keywords}}\n\n" + senderLabel + "{{sender}}\n" + groupLabel + "{{group}}\n" + timeLabel + "{{time}}\n\n{{content}}"
	}
	return truncate(renderAlertTemplate(trimmed, meta, sender, group, when, headerKeywords, messageTypeText, contentText, 1200, discordEscaper), 2000), nil
}
