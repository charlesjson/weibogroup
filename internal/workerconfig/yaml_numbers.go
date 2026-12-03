package workerconfig

import (
	"errors"
	"math"
	"math/big"
	"regexp"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

// Grammars of the integer and float types in the released js-yaml 4.2.0
// default schema. A leading zero alone never selects a different radix.
var (
	jsInteger      = regexp.MustCompile(`^[+-]?(?:[0-9]+|0b[01]+|0o[0-7]+|0x[0-9a-fA-F]+)$`)
	jsFloat        = regexp.MustCompile(`^(?:[+-]?[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$`)
	jsSpecialFloat = regexp.MustCompile(`^(?:[+-]?\.(?:inf|Inf|INF)|\.(?:nan|NaN|NAN))$`)
)

// Normalize original scalar lexemes before go-yaml constructs Go values.
// Keeping the node tree preserves quoting, explicit tags, anchors and merges.
func resolveApplicationNumbers(n *yaml.Node) error {
	if n.Kind != yaml.ScalarNode {
		for _, child := range n.Content {
			if err := resolveApplicationNumbers(child); err != nil {
				return err
			}
		}
		return nil
	}
	numeric := n.Tag == "!!int" || n.Tag == "!!float"
	explicit := n.Style&yaml.TaggedStyle != 0
	if explicit && !numeric {
		return nil
	}
	if !explicit && (n.Style != 0 || (!numeric && n.Tag != "!!str")) {
		return nil
	}

	text := n.Value
	if !(explicit && n.Tag == "!!int") && jsSpecialFloat.MatchString(text) {
		n.Tag = "!!float"
		return nil
	}
	isInteger := jsInteger.MatchString(text) && !(explicit && n.Tag == "!!float")
	isDecimal := jsFloat.MatchString(text) && !(explicit && n.Tag == "!!int")
	if isInteger || isDecimal {
		unsigned := strings.TrimPrefix(strings.TrimPrefix(text, "+"), "-")
		var value float64
		if isInteger && (strings.HasPrefix(unsigned, "0x") || strings.HasPrefix(unsigned, "0o") || strings.HasPrefix(unsigned, "0b")) {
			i, _ := new(big.Int).SetString(text, 0) // radix prefix and digits checked above
			value, _ = i.Float64()
		} else {
			value, _ = strconv.ParseFloat(text, 64)
		}
		if !math.IsInf(value, 0) {
			n.Tag = "!!float" // js-yaml exposes both types as a JS Number.
			n.Value = strconv.FormatFloat(value, 'g', -1, 64)
			return nil
		}
	}
	if explicit {
		return errors.New("invalid explicitly tagged YAML number")
	}
	// e.g. 1_0 or 0X10 are numbers only in go-yaml.
	if numeric {
		n.Tag = "!!str"
	}
	return nil
}
