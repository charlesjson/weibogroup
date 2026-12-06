package workerconfig

import (
	"bytes"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestOpenServiceLog(t *testing.T) {
	t.Run("writes to LOG_DIR file and fallback", func(t *testing.T) {
		dir := t.TempDir()
		t.Setenv("LOG_DIR", dir)
		var buf bytes.Buffer
		w, closeFn := OpenServiceLog("svc.log", &buf, "")
		if _, err := w.Write([]byte("hello\n")); err != nil {
			t.Fatal(err)
		}
		closeFn()
		if buf.String() != "hello\n" {
			t.Fatalf("fallback got %q", buf.String())
		}
		raw, err := os.ReadFile(filepath.Join(dir, "svc.log"))
		if err != nil {
			t.Fatal(err)
		}
		if string(raw) != "hello\n" {
			t.Fatalf("file got %q", string(raw))
		}
	})

	t.Run("falls back to defaultDir when LOG_DIR unset", func(t *testing.T) {
		dir := t.TempDir()
		t.Setenv("LOG_DIR", "")
		var buf bytes.Buffer
		w, closeFn := OpenServiceLog("matcher.log", &buf, dir)
		_, _ = w.Write([]byte("line1\n"))
		closeFn()
		raw, err := os.ReadFile(filepath.Join(dir, "matcher.log"))
		if err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(string(raw), "line1") {
			t.Fatalf("expected line1 in %q", string(raw))
		}
	})

	t.Run("returns fallback when both dirs empty", func(t *testing.T) {
		t.Setenv("LOG_DIR", "  ")
		var buf bytes.Buffer
		w, closeFn := OpenServiceLog("svc.log", &buf, "")
		defer closeFn()
		if w != &buf {
			t.Fatalf("expected exact fallback writer")
		}
	})
}
