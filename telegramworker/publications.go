package main

import (
	"fmt"
	"html"
	"net/url"
	"regexp"
	"strings"
	"unicode/utf16"
)

var citation = regexp.MustCompile(`\[[0-9]+(?:[，,\s|｜]+[0-9]+)*\]`)
var number = regexp.MustCompile(`[0-9]+`)

func citationHTML(text string, base *url.URL, account, group string) string {
	text = html.EscapeString(text)
	return citation.ReplaceAllStringFunc(text, func(s string) string {
		link := func(id, label string) string {
			u := *base
			u.RawQuery = url.Values{"accountId": {account}, "groupId": {group}, "messageId": {id}}.Encode()
			return fmt.Sprintf("<a href=\"%s\">%s</a>", html.EscapeString(u.String()), label)
		}
		if id := s[1 : len(s)-1]; number.FindString(id) == id {
			return link(id, s)
		}
		return number.ReplaceAllStringFunc(s, func(id string) string { return link(id, id) })
	})
}
func publicationChunks(text string) []string {
	r := utf16.Encode([]rune(strings.TrimSpace(text)))
	out := []string{}
	for len(r) > 3400 {
		end := 3400
		for i := end; i >= 2040; i-- {
			if r[i] == ' ' || r[i] == '\n' {
				end = i + 1
				break
			}
		}
		for i := end - 1; i > 0; i-- {
			if r[i] == ']' {
				break
			}
			if r[i] == '[' {
				end = i
				break
			}
		}
		if r[end-1] >= 0xd800 && r[end-1] <= 0xdbff {
			end--
		}
		out = append(out, string(utf16.Decode(r[:end])))
		r = r[end:]
	}
	return append(out, string(utf16.Decode(r)))
}
