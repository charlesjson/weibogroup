package jsvalue

import (
	"sort"
	"strings"
	"unicode/utf8"
)

//go:generate node ../../scripts/generate-js-lowercase.mjs

type lowerRange struct{ first, last, step, delta rune }
type casingContext uint8

const (
	caseOther casingContext = iota
	caseIgnorable
	caseCased
)

type contextRange struct {
	first, last rune
	kind        casingContext
}

func contextOf(r rune) casingContext {
	i := sort.Search(len(caseContexts), func(i int) bool { return caseContexts[i].last >= r })
	if i < len(caseContexts) && caseContexts[i].first <= r {
		return caseContexts[i].kind
	}
	return caseOther
}

func followedByCased(s string) bool {
	for _, r := range s {
		if kind := contextOf(r); kind != caseIgnorable {
			return kind == caseCased
		}
	}
	return false
}

func lowerRune(r rune) rune {
	i := sort.Search(len(lowerRanges), func(i int) bool { return lowerRanges[i].last >= r })
	if i < len(lowerRanges) {
		m := lowerRanges[i]
		if r >= m.first && (r-m.first)%m.step == 0 {
			return r + m.delta
		}
	}
	return r
}

// Lower reproduces String.prototype.toLowerCase in the reference runtime.
// Final_Sigma looks past case-ignorable characters on both sides. All other
// default mappings, including multi-codepoint expansions, are unconditional.
func Lower(s string) string {
	var b strings.Builder
	b.Grow(len(s))
	withSigma := strings.ContainsRune(s, 'Σ')
	precedingCased := false
	for pos, r := range s {
		switch {
		case r == 'Σ' && precedingCased && !followedByCased(s[pos+utf8.RuneLen(r):]):
			b.WriteRune('ς')
		case lowerExpansions[r] != "":
			b.WriteString(lowerExpansions[r])
		default:
			b.WriteRune(lowerRune(r))
		}
		if withSigma {
			if kind := contextOf(r); kind != caseIgnorable {
				precedingCased = kind == caseCased
			}
		}
	}
	return b.String()
}
