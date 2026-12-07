package viewer

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"mime"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"weibogroup/internal/jsvalue"
)

type schemaType []string

func (st *schemaType) UnmarshalJSON(data []byte) error {
	var single string
	if err := json.Unmarshal(data, &single); err == nil {
		if single != "" {
			*st = schemaType{single}
		} else {
			*st = nil
		}
		return nil
	}
	var multi []string
	if err := json.Unmarshal(data, &multi); err != nil {
		return err
	}
	*st = multi
	return nil
}

func (st schemaType) primary() string {
	for _, t := range st {
		if t != "null" {
			return t
		}
	}
	if len(st) > 0 {
		return st[0]
	}
	return ""
}

func (st schemaType) allowsNull() bool {
	return slices.Contains(st, "null")
}

var uuidFormatPattern = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)

type schema struct {
	Type                                     schemaType
	Pattern, Format                          string
	compiledPattern                          *regexp.Regexp
	Properties                               map[string]schema
	Required, PropertyNames                  []string
	Enum                                     []any
	AnyOf                                    []schema
	Minimum, Maximum                         *int
	MinLength, MaxLength, MinItems, MaxItems int
	UniqueItems                              bool
	AdditionalProperties                     *bool
	MinProperties                            int
	Items                                    *schema
}

func (s *schema) compile() {
	if s == nil {
		return
	}
	if s.Pattern != "" && !strings.HasPrefix(s.Pattern, "^(?") {
		if re, err := regexp.Compile(strings.ReplaceAll(s.Pattern, `\u00`, `\x`)); err == nil {
			s.compiledPattern = re
		}
	}
	for k, child := range s.Properties {
		child.compile()
		s.Properties[k] = child
	}
	for i := range s.AnyOf {
		s.AnyOf[i].compile()
	}
	if s.Items != nil {
		s.Items.compile()
	}
}
type contract struct {
	Params, Querystring, Body *schema
	OperationID               string
}

func (c contract) validate(r *request) error {
	if r.routeMethod != "GET" {
		err := parseWriteBody(r)
		if err != nil {
			return err
		}
	}
	if c.Params != nil {
		values := object{}
		for k := range c.Params.Properties {
			values[k] = r.PathValue(k)
		}
		if err := c.Params.check(values, "params"); err != nil {
			return err
		}
		for k, v := range values {
			if n, ok := v.(float64); ok {
				r.SetPathValue(k, strconv.FormatFloat(n, 'f', -1, 64))
			}
		}
	}
	if c.Querystring != nil {
		values := object{}
		for k, vs := range r.q {
			if len(vs) == 1 {
				values[k] = vs[0]
			} else {
				values[k] = vs
			}
		}
		if err := c.Querystring.check(values, "querystring"); err != nil {
			return err
		}
		for k, v := range values {
			if n, ok := v.(float64); ok {
				r.q.Set(k, strconv.FormatFloat(n, 'f', -1, 64))
			} else {
				r.q.Set(k, fmt.Sprint(v))
			}
		}
	}
	if c.Body != nil {
		return c.Body.check(r.body, "body")
	}
	return nil
}

func (s schema) check(v any, path string) error {
	fail := func(msg string) error { return invalid(path + " " + msg) }
	if len(s.AnyOf) > 0 {
		valid := false
		var first error
		for _, branch := range s.AnyOf {
			if len(branch.Type) == 0 && len(branch.AnyOf) == 0 {
				branch.Type = schemaType{"object"}
			}
			if err := branch.check(v, path); err == nil {
				valid = true
				break
			} else if first == nil {
				first = err
			}
		}
		if !valid {
			return first
		}
	}
	if v == nil && s.Type.allowsNull() {
		return nil
	}
	primary := s.Type.primary()
	switch primary {
	case "null":
		if v != nil {
			return fail("must be null")
		}
	case "object":
		o, ok := v.(object)
		if !ok || o == nil {
			return fail("must be object")
		}
		if len(o) < s.MinProperties {
			return fail(fmt.Sprintf("must NOT have fewer than %d properties", s.MinProperties))
		}
		for _, k := range s.Required {
			if _, ok := o[k]; !ok {
				return fail("must have required property '" + k + "'")
			}
		}
		for k := range o {
			if _, ok := s.Properties[k]; !ok && s.AdditionalProperties != nil && !*s.AdditionalProperties {
				return fail("must NOT have additional properties")
			}
		}
		for _, k := range s.PropertyNames {
			value, exists := o[k]
			if !exists {
				continue
			}
			child := s.Properties[k]
			value = child.coerce(value)
			if err := child.check(value, path+"/"+k); err != nil {
				return err
			}
			o[k] = value
		}
	case "array":
		a, ok := v.([]any)
		if !ok {
			return fail("must be array")
		}
		if len(a) < s.MinItems {
			return fail(fmt.Sprintf("must NOT have fewer than %d items", s.MinItems))
		}
		if s.MaxItems > 0 && len(a) > s.MaxItems {
			return fail(fmt.Sprintf("must NOT have more than %d items", s.MaxItems))
		}
		used := map[string]int{}
		for i, item := range a {
			item = s.Items.coerce(item)
			a[i] = item
			if err := s.Items.check(item, fmt.Sprintf("%s/%d", path, i)); err != nil {
				return err
			}
			if s.UniqueItems {
				k := string(jsonBytes(item))
				if prev, ok := used[k]; ok {
					return fail(fmt.Sprintf("must NOT have duplicate items (items ## %d and %d are identical)", i, prev))
				}
				used[k] = i
			}
		}
	case "integer", "number":
		n, ok := v.(float64)
		if !ok || math.IsNaN(n) || math.IsInf(n, 0) || primary == "integer" && math.Trunc(n) != n {
			return fail("must be " + primary)
		}
		if s.Minimum != nil && n < float64(*s.Minimum) {
			return fail(fmt.Sprintf("must be >= %d", *s.Minimum))
		}
		if s.Maximum != nil && n > float64(*s.Maximum) {
			return fail(fmt.Sprintf("must be <= %d", *s.Maximum))
		}
	case "boolean":
		if _, ok := v.(bool); !ok {
			return fail("must be boolean")
		}
	case "string":
		t, ok := v.(string)
		if !ok {
			return fail("must be string")
		}
		n := utf8.RuneCountInString(t)
		if n < s.MinLength {
			return fail(fmt.Sprintf("must NOT have fewer than %d characters", s.MinLength))
		}
		if s.MaxLength > 0 && n > s.MaxLength {
			return fail(fmt.Sprintf("must NOT have more than %d characters", s.MaxLength))
		}
		if s.Pattern != "" {
			match := false
			if strings.HasPrefix(s.Pattern, "^(?") {
				match = (!strings.HasPrefix(s.Pattern, "^(?!") || t != "." && t != "..") && jsvalue.Trim(t) != "" && strings.IndexFunc(t, func(c rune) bool { return c < 32 || c == 127 }) < 0
			} else if s.compiledPattern != nil {
				match = s.compiledPattern.MatchString(t)
			} else {
				match, _ = regexp.MatchString(strings.ReplaceAll(s.Pattern, `\u00`, `\x`), t)
			}
			if !match {
				return fail(`must match pattern "` + s.Pattern + `"`)
			}
		}
		if s.Format == "uuid" && !uuidFormatPattern.MatchString(t) {
			return fail(`must match format "uuid"`)
		}
	}
	if len(s.Enum) > 0 && !slices.ContainsFunc(s.Enum, func(value any) bool {
		return value == v || (primary == "integer" || primary == "number") && fmt.Sprint(value) == fmt.Sprint(v)
	}) {
		return fail("must be equal to one of the allowed values")
	}
	return nil
}

// Fastify configures AJV with coerceTypes=array. Validation must see the
// converted value in both query parameters and read-only batch payloads.
func (s schema) coerce(v any) any {
	if v == nil && (s.Type.allowsNull() || (len(s.Type) == 0 && len(s.AnyOf) > 0)) {
		return nil
	}
	primary := s.Type.primary()
	if a, ok := v.([]any); ok && len(a) == 1 && primary != "array" {
		v = a[0]
	}
	switch primary {
	case "array":
		switch v.(type) {
		case string, float64, bool, nil:
			return []any{v}
		}
	case "string":
		switch x := v.(type) {
		case nil:
			return ""
		case float64, bool:
			return string(jsonBytes(x))
		}
	case "integer", "number":
		if v == nil {
			return float64(0)
		}
		if v != "" {
			if n, ok := jsvalue.Number(v); ok {
				return n
			}
		}
	case "boolean":
		switch v {
		case nil, "false", float64(0):
			return false
		case "true", float64(1):
			return true
		}
	}
	return v
}

func parseWriteBody(r *request) error {
	// Fastify dispatches by the bare type even for unrecognized parameters.
	if _, declared := r.Header["Content-Type"]; !declared && r.ContentLength == 0 && len(r.TransferEncoding) == 0 {
		return nil
	}
	header, _, _ := strings.Cut(r.Header.Get("Content-Type"), ";")
	mediaType, _, err := mime.ParseMediaType(header)
	// The registered multipart plugin leaves body unset.
	if err == nil && mediaType == "multipart/form-data" {
		return nil
	}
	if err != nil || mediaType != "application/json" && mediaType != "text/plain" {
		return apiError{415, "FST_ERR_CTP_INVALID_MEDIA_TYPE", "Unsupported Media Type"}
	}
	const max = 35 << 20
	data, err := io.ReadAll(io.LimitReader(r.Body, max+1))
	if err != nil {
		return err
	}
	if len(data) > max {
		return apiError{413, "FST_ERR_CTP_BODY_TOO_LARGE", "Request body is too large"}
	}
	if mediaType == "text/plain" {
		return nil
	}
	if len(data) == 0 {
		return apiError{400, "FST_ERR_CTP_EMPTY_JSON_BODY", "Body cannot be empty when content-type is set to 'application/json'"}
	}
	var payload any
	// The released JSON parser consumes exactly one initial UTF-8 BOM.
	data = bytes.TrimPrefix(data, []byte("\xef\xbb\xbf"))
	if err = json.Unmarshal(data, &payload); err != nil || forbiddenJSONProperty(payload) {
		return apiError{400, "FST_ERR_CTP_INVALID_JSON_BODY", "Body is not valid JSON but content-type is set to 'application/json'"}
	}
	r.body, _ = payload.(object)
	return nil
}

// Fastify's secure-json-parse rejects these properties before schema validation,
// including for routes without a body schema.
func forbiddenJSONProperty(v any) bool {
	switch x := v.(type) {
	case map[string]any:
		if _, ok := x["__proto__"]; ok {
			return true
		}
		if ctor, ok := x["constructor"].(map[string]any); ok {
			if _, ok := ctor["prototype"]; ok {
				return true
			}
		}
		for _, child := range x {
			if forbiddenJSONProperty(child) {
				return true
			}
		}
	case []any:
		for _, child := range x {
			if forbiddenJSONProperty(child) {
				return true
			}
		}
	}
	return false
}

// Both startup and the pre-drain container probe use this parser and the
// digest compiled from the candidate's generated contracts.
func loadRequestContracts(dir string) (map[string]contract, error) {
	data, err := os.ReadFile(filepath.Join(dir, "requests.json"))
	if err != nil {
		return nil, errors.New("request schema is not readable")
	}
	var contracts map[string]contract
	if json.Unmarshal(data, &contracts) != nil || len(contracts) == 0 {
		return nil, errors.New("invalid request schema")
	}
	hash := sha256.Sum256(data)
	if hex.EncodeToString(hash[:]) != RequestSchemaSHA256 {
		return nil, errors.New("request schema does not match candidate")
	}
	for k, c := range contracts {
		c.Params.compile()
		c.Querystring.compile()
		c.Body.compile()
		contracts[k] = c
	}
	return contracts, nil
}
func CheckRequestResources(dir string) error { _, err := loadRequestContracts(dir); return err }
