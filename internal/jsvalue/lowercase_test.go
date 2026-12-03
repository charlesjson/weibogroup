package jsvalue

import (
	"crypto/sha256"
	"fmt"
	"io"
	"strings"
	"testing"
	"unicode/utf8"
)

func TestLowerMatchesReleasedUnicode(t *testing.T) {
	// Digest the same NUL-separated scalar and context corpus as the independent
	// Node oracle in generate-js-lowercase.mjs. Batching bounds allocations.
	const want = "b058bd52116ee5385f7ed6fbf13ed3b0f35acae1cee709a9f5d670e2498bff50"
	h := sha256.New()
	var batch strings.Builder
	for r := rune(0); r <= utf8.MaxRune; r++ {
		if !utf8.ValidRune(r) {
			continue
		}
		ch := string(r)
		batch.WriteString(ch + "\x00" + ch + "Σ\x00A" + ch + "Σ\x00AΣ" + ch + "\x00AΣ" + ch + "A\x00")
		if batch.Len() >= 32768 {
			io.WriteString(h, Lower(batch.String()))
			batch.Reset()
		}
	}
	io.WriteString(h, Lower(batch.String()))
	if got := fmt.Sprintf("%x", h.Sum(nil)); got != want {
		t.Fatalf("reference corpus SHA-256: got %s, want %s", got, want)
	}
}
