package workerconfig

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"strconv"
	"strings"

	"gopkg.in/yaml.v3"
)

// Preserve the Uint8Array/string distinction at the Go application boundary.
// An unexported payload also prevents encoding/json from converting bytes back
// into a base64 string when validating an ordinary typed application field.
type yamlBinary struct{ bytes []byte }

type yamlDocument struct {
	source   []rune
	lines    []int
	done     map[*yaml.Node]any
	visiting map[*yaml.Node]bool
}

func applicationYAML(root *yaml.Node, data []byte) (map[string]any, error) {
	// go-yaml counts characters in its start marks, with CRLF as one line break.
	src := strings.TrimPrefix(strings.NewReplacer("\r\n", "\n", "\r", "\n", "\u0085", "\n", "\u2028", "\n", "\u2029", "\n").Replace(string(data)), "\uFEFF")
	d := yamlDocument{source: []rune(src), lines: []int{0}, done: make(map[*yaml.Node]any), visiting: make(map[*yaml.Node]bool)}
	for i, c := range d.source {
		if c == '\n' {
			d.lines = append(d.lines, i+1)
		}
	}
	v, err := d.value(root, 0)
	if err != nil {
		return nil, err
	}
	m, ok := v.(map[string]any)
	if !ok {
		return nil, errors.New("expected YAML mapping")
	}
	return m, nil
}

// go-yaml omits a non-specific ! in Node.Tag. Recover only the properties at
// the parser's node start; tag-looking content inside quoted/block values is
// never scanned. An optional anchor can precede the tag across comment lines.
func (d *yamlDocument) nonSpecific(n *yaml.Node) bool {
	if n.Style&yaml.TaggedStyle != 0 || n.Line < 1 || n.Line > len(d.lines) {
		return false
	}
	pos := d.lines[n.Line-1] + n.Column - 1
	if pos < 0 || pos >= len(d.source) {
		return false
	}
	if n.Anchor != "" && d.source[pos] == '&' {
		pos += 1 + len([]rune(n.Anchor))
		for pos < len(d.source) {
			switch d.source[pos] {
			case ' ', '\t', '\n':
				pos++
			case '#':
				for pos < len(d.source) && d.source[pos] != '\n' {
					pos++
				}
			default:
				return d.source[pos] == '!'
			}
		}
	}
	return pos < len(d.source) && d.source[pos] == '!'

}

func (d *yamlDocument) value(n *yaml.Node, depth int) (any, error) {
	if v, ok := d.done[n]; ok {
		return v, nil
	}
	if n == nil || d.visiting[n] || depth > 100 {
		return nil, errors.New("invalid or deeply nested YAML reference")
	}
	if n.Tag == "!!binary" && n.Kind != yaml.ScalarNode {
		return nil, errors.New("expected a scalar for !!binary")
	}
	d.visiting[n] = true
	defer delete(d.visiting, n)
	var v any
	var err error
	switch n.Kind {
	case yaml.DocumentNode:
		v, err = d.value(n.Content[0], depth)
	case yaml.AliasNode:
		v, err = d.value(n.Alias, depth+1)
	case yaml.MappingNode:
		v, err = d.mapping(n, depth)
	case yaml.SequenceNode:
		items := make([]any, 0, len(n.Content))
		for _, child := range n.Content {
			item, e := d.value(child, depth+1)
			if e != nil {
				return nil, e
			}
			items = append(items, item)
		}
		v = items
	case yaml.ScalarNode:
		switch {
		case d.nonSpecific(n):
			if n.Value != "" || n.Style != 0 {
				v = n.Value
			}
		case n.Tag == "!!binary":
			v, err = applicationBinary(n)
		default:
			scalar := *n
			if err = resolveApplicationNumber(&scalar); err == nil {
				err = scalar.Decode(&v)
			}
		}
	default:
		return nil, errors.New("unknown YAML node")
	}
	if err == nil {
		d.done[n] = v
	}
	return v, err
}

func (d *yamlDocument) mapping(n *yaml.Node, depth int) (map[string]any, error) {
	m := make(map[string]any)
	explicit := make(map[string]bool)
	for i := 0; i < len(n.Content); i += 2 {
		k := n.Content[i]
		key, err := d.value(k, depth+1)
		if err != nil {
			return nil, err
		}
		value, err := d.value(n.Content[i+1], depth+1)
		if err != nil {
			return nil, err
		}
		if k.Tag == "!!merge" && !d.nonSpecific(k) {
			sources, sequence := value.([]any)
			if !sequence {
				sources = []any{value}
			}
			if len(sources) > 20 {
				return nil, errors.New("too many YAML merges")
			}
			for _, source := range sources {
				fields, ok := source.(map[string]any)
				if !ok {
					return nil, errors.New("expected mapping in YAML merge")
				}
				for name, v := range fields {
					if _, exists := m[name]; !exists {
						m[name] = v
					}
				}
			}
			continue
		}
		name, err := applicationKey(key)
		if err != nil {
			return nil, err
		}
		if explicit[name] {
			return nil, fmt.Errorf("duplicate YAML key at line %d", k.Line)
		}
		explicit[name] = true
		m[name] = value
	}
	return m, nil
}

func applicationKey(v any) (string, error) {
	switch x := v.(type) {
	case nil:
		return "null", nil
	case string:
		return x, nil
	case bool:
		return strconv.FormatBool(x), nil
	case float64:
		switch {
		case x == 0:
			return "0", nil
		case math.IsNaN(x):
			return "NaN", nil
		case math.IsInf(x, 1):
			return "Infinity", nil
		case math.IsInf(x, -1):
			return "-Infinity", nil
		}
		// encoding/json uses ECMAScript's decimal/exponent thresholds and a
		// shortest round-trip representation. In particular, 1e6 is "1000000".
		b, err := json.Marshal(x)
		return string(b), err
	case yamlBinary:
		s := make([]string, len(x.bytes))
		for i, b := range x.bytes {
			s[i] = strconv.Itoa(int(b))
		}
		return strings.Join(s, ","), nil
	case map[string]any:
		return "[object Object]", nil
	case []any:
		s := make([]string, len(x))
		for i, e := range x {
			if _, nested := e.([]any); nested {
				return "", errors.New("nested array in YAML key")
			}
			if e != nil {
				var err error
				s[i], err = applicationKey(e)
				if err != nil {
					return "", err
				}
			}
		}
		return strings.Join(s, ","), nil
	default:
		return fmt.Sprint(x), nil
	}
}

func applicationBinary(n *yaml.Node) (yamlBinary, error) {
	// js-yaml 4.2 counts all non-CR/LF base64 characters (including padding)
	// in quartets, then constructs the Uint8Array from the unpadded sextets.
	s := strings.NewReplacer("\r", "", "\n", "").Replace(n.Value)
	if len(s)%4 != 0 || (s == "" && n.Style&^yaml.TaggedStyle == 0) {
		return yamlBinary{}, errors.New("invalid YAML binary")
	}
	raw := strings.ReplaceAll(s, "=", "")
	if raw == "" {
		return yamlBinary{[]byte{0, 0, 0}}, nil
	}
	if len(raw)%4 == 1 {
		if !strings.ContainsRune("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/", rune(raw[len(raw)-1])) {
			return yamlBinary{}, errors.New("invalid YAML binary")
		}
		raw = raw[:len(raw)-1]
	}
	b, err := base64.RawStdEncoding.DecodeString(raw)
	return yamlBinary{b}, err
}
