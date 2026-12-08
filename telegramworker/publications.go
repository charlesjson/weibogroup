package main

import (
	"fmt"
	"html"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf16"
)

var (
	citation     = regexp.MustCompile(`\[[0-9]+(?:[，,\s|｜]+[0-9]+)*\]`)
	number       = regexp.MustCompile(`[0-9]+`)
	mdFencedCode = regexp.MustCompile("(?s)```(?:[A-Za-z0-9_+-]+)?\\n?(.*?)```")
	mdInlineCode = regexp.MustCompile("`([^`\n]+)`")
	mdHeading    = regexp.MustCompile(`^#{1,6}\s+(.+)$`)
	mdBullet     = regexp.MustCompile(`^(\s*)[-*]\s+(.+)$`)
	mdBold       = regexp.MustCompile(`\*\*([^*\n]+?)\*\*`)
	mdItalic     = regexp.MustCompile(`(^|[^*])\*([^*\s<>][^*\n<>]*?[^*\s<>]|[^*\s<>])\*([^*]|$)`)
)

func replaceAllSubmatch1(re *regexp.Regexp, s string, fn func(sub1 string) string) string {
	matches := re.FindAllStringSubmatchIndex(s, -1)
	if len(matches) == 0 {
		return s
	}
	var b strings.Builder
	b.Grow(len(s))
	last := 0
	for _, m := range matches {
		b.WriteString(s[last:m[0]])
		b.WriteString(fn(s[m[2]:m[3]]))
		last = m[1]
	}
	b.WriteString(s[last:])
	return b.String()
}

func markdownToTelegramHTMLWithCitations(text string, base *url.URL, account, group string) string {
	escaped := html.EscapeString(text)

	// Protect fenced code blocks and inline code before Markdown & citation transforms.
	var placeholders []string
	stash := func(replacement string) string {
		idx := len(placeholders)
		placeholders = append(placeholders, replacement)
		return fmt.Sprintf("\x00CODE%d\x00", idx)
	}
	escaped = replaceAllSubmatch1(mdFencedCode, escaped, func(sub1 string) string {
		code := strings.TrimRight(sub1, "\n")
		return stash("<pre><code>" + code + "</code></pre>")
	})
	escaped = replaceAllSubmatch1(mdInlineCode, escaped, func(sub1 string) string {
		return stash("<code>" + sub1 + "</code>")
	})

	// Line-level transforms: headings and bullet lists.
	lines := strings.Split(escaped, "\n")
	for i, line := range lines {
		if m := mdHeading.FindStringSubmatch(line); m != nil {
			title := strings.TrimSpace(mdBold.ReplaceAllString(m[1], "$1"))
			lines[i] = "<b>" + title + "</b>"
		} else if m := mdBullet.FindStringSubmatch(line); m != nil {
			lines[i] = m[1] + "• " + m[2]
		}
	}
	escaped = strings.Join(lines, "\n")

	// Inline bold & italic transforms (3-pass so italic never crosses HTML tag
	// boundaries while valid **bold *nested* text** still renders cleanly).
	escaped = mdBold.ReplaceAllString(escaped, "<b>$1</b>")
	// Apply italic twice to handle adjacent *a* *b* spans that share a separator character.
	for range 2 {
		escaped = mdItalic.ReplaceAllString(escaped, "${1}<i>${2}</i>${3}")
	}
	escaped = mdBold.ReplaceAllString(escaped, "<b>$1</b>")

	// Link [msgid] citations when viewer URL is publicly reachable.
	if isPublicViewerURL(base) {
		u := *base
		u.RawQuery = url.Values{"accountId": {account}, "groupId": {group}}.Encode()
		escapedPrefix := html.EscapeString(u.String() + "&messageId=")
		link := func(id, label string) string {
			return `<a href="` + escapedPrefix + id + `">` + label + `</a>`
		}
		escaped = citation.ReplaceAllStringFunc(escaped, func(s string) string {
			if id := s[1 : len(s)-1]; number.FindString(id) == id {
				return link(id, s)
			}
			return number.ReplaceAllStringFunc(s, func(id string) string { return link(id, id) })
		})
	}

	// Restore stashed code blocks in a single pass.
	if len(placeholders) > 0 {
		pairs := make([]string, 0, len(placeholders)*2)
		for i, rep := range placeholders {
			pairs = append(pairs, fmt.Sprintf("\x00CODE%d\x00", i), rep)
		}
		escaped = strings.NewReplacer(pairs...).Replace(escaped)
	}
	return escaped
}

func citationHTML(text string, base *url.URL, account, group string) string {
	return markdownToTelegramHTMLWithCitations(text, base, account, group)
}

func formatAIHeader(locale, kind, groupName, fromDate, toDate, profile string) string {
	if groupName == "" && fromDate == "" {
		return ""
	}
	dateRange := fromDate
	if toDate != "" && toDate != fromDate {
		dateRange = fromDate + " ~ " + toDate
	}
	key := "telegram.ai.headerAsk"
	if kind == "summary" {
		key = "telegram.ai.headerSummary"
	}
	header := localizeText(locale, key, "group", groupName, "date", dateRange)
	if profile != "" {
		header += localizeText(locale, "telegram.ai.headerProfile", "profile", profile)
	}
	return "<b>" + htmlEscaper.Replace(header) + "</b>"
}

func publicationChunks(text string) []string {
	r := utf16.Encode([]rune(strings.TrimSpace(text)))
	out := []string{}
	for len(r) > 3400 {
		end := 3400
		found := false
		// 1. Prefer paragraph boundary (\n\n)
		for i := end - 1; i >= 2040; i-- {
			if r[i] == '\n' && i > 0 && r[i-1] == '\n' {
				end = i + 1
				found = true
				break
			}
		}
		// 2. Fallback to line boundary (\n)
		if !found {
			for i := end; i >= 2040; i-- {
				if r[i] == '\n' {
					end = i + 1
					found = true
					break
				}
			}
		}
		// 3. Fallback to space boundary
		if !found {
			for i := end; i >= 2040; i-- {
				if r[i] == ' ' {
					end = i + 1
					break
				}
			}
		}
		// Never split inside a [citation]
		for i := end - 1; i > max(0, end-200); i-- {
			if r[i] == ']' {
				break
			}
			if r[i] == '[' {
				end = i
				break
			}
		}
		// Never split a UTF-16 surrogate pair
		if end > 0 && r[end-1] >= 0xd800 && r[end-1] <= 0xdbff {
			end--
		}
		if end <= 0 {
			end = min(3400, len(r))
		}
		out = append(out, string(utf16.Decode(r[:end])))
		r = r[end:]
	}
	return append(out, string(utf16.Decode(r)))
}
