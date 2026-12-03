// Package jsvalue implements the scalar conversions shared by the archive config
// and the deployed HTTP request schemas.
package jsvalue

import (
	"math"
	"math/big"
	"regexp"
	"strconv"
	"strings"
)

// ECMAScript WhiteSpace and LineTerminator, as accepted by the reference
// runtime. This cutset is independent of the Go toolchain's Unicode tables.
const jsWhitespace = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005" +
	"\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff"

func Trim(s string) string { return strings.Trim(s, jsWhitespace) }

var decimalNumber = regexp.MustCompile(`^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$`)

// Number converts supported JS scalar values to finite numbers.
func Number(value any) (float64, bool) {
	switch v := value.(type) {
	case float64:
		return v, !math.IsNaN(v) && !math.IsInf(v, 0)
	case bool:
		if v {
			return 1, true
		}
		return 0, true
	case string:
		s := Trim(v)
		if s == "" {
			return 0, true
		}
		if decimalNumber.MatchString(s) {
			n, err := strconv.ParseFloat(s, 64)
			return n, err == nil
		}
		if len(s) < 3 || s[0] != '0' {
			return 0, false
		}
		var base int
		switch s[1] {
		case 'b', 'B':
			base = 2
		case 'o', 'O':
			base = 8
		case 'x', 'X':
			base = 16
		default:
			return 0, false
		}
		if s[2] == '+' || s[2] == '-' {
			return 0, false
		}
		n, ok := new(big.Int).SetString(s[2:], base)
		if !ok {
			return 0, false
		}
		f, _ := n.Float64()
		return f, !math.IsInf(f, 0)
	default:
		return 0, false
	}
}

func IsSpace(r rune) bool { return strings.ContainsRune(jsWhitespace, r) }
