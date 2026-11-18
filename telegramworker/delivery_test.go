package main

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestPublicationChunksPreserveCitationAndUnicode(t *testing.T) {
	body := strings.Repeat("长", 3398) + "[123, 456]" + strings.Repeat("😀", 4)
	chunks := publicationChunks(body)
	if len(chunks) != 2 || strings.Join(chunks, "") != body || !strings.HasPrefix(chunks[1], "[123, 456]") {
		t.Fatalf("citation split across %d chunks", len(chunks))
	}
	base, _ := url.Parse("https://archive.example/")
	result := citationHTML("<test> [123, 456]", base, "a", "g")
	if strings.Count(result, "<a href=") != 2 || !strings.Contains(result, "&lt;test&gt;") {
		t.Fatalf("unexpected HTML %s", result)
	}
}
func TestAPIErrorAndAlertTemplate(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.WriteHeader(http.StatusTooManyRequests)
		_, _ = w.Write([]byte(`{"ok":false,"error_code":429,"description":"limit for secret-token","parameters":{"retry_after":24}}`))
	}))
	defer srv.Close()
	c := newClient(bot{Token: "secret-token", Root: srv.URL})
	defer c.http.CloseIdleConnections()
	err := c.call(context.Background(), "sendMessage", params{"chat_id": "123"}, nil)
	var e *apiError
	if !errors.As(err, &e) || e.Code != 429 || e.RetryAfter != 24 || strings.Contains(e.Error(), c.Token) {
		t.Fatal("rate limit or redaction was lost")
	}
	text, err := renderAlert(`{"matchedKeywords":["<k>"],"content":"<&","messageTime":0}`, "{{keywords}} {{time}} {{content}}", "en", time.UTC)
	if err != nil || text != "#&lt;k&gt; 1970-01-01 00:00:00 &lt;&amp;" {
		t.Fatalf("alert = %q, %v", text, err)
	}
}
