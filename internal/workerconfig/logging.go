package workerconfig

import (
	"io"
	"os"
	"path/filepath"
	"strings"
)

// OpenServiceLog opens <LOG_DIR>/<filename> (falling back to defaultDir when
// LOG_DIR is unset and defaultDir is non-empty) in append mode and returns a
// writer targeting both fallback and the file, together with a close func.
func OpenServiceLog(filename string, fallback io.Writer, defaultDir string) (io.Writer, func()) {
	noop := func() {}
	dir := strings.TrimSpace(os.Getenv("LOG_DIR"))
	if dir == "" {
		dir = strings.TrimSpace(defaultDir)
	}
	if dir == "" || filename == "" {
		return fallback, noop
	}
	if os.MkdirAll(dir, 0755) != nil {
		return fallback, noop
	}
	f, err := os.OpenFile(filepath.Join(dir, filename), os.O_CREATE|os.O_APPEND|os.O_WRONLY, 0644)
	if err != nil {
		return fallback, noop
	}
	return io.MultiWriter(fallback, f), func() { _ = f.Close() }
}
