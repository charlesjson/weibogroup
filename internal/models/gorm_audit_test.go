package models

import (
	"go/ast"
	"go/parser"
	"go/token"
	"io/fs"
	"os"
	"path/filepath"
	"reflect"
	"regexp"
	"strconv"
	"strings"
	"testing"
)

func parseGormDefault(gormTag string) (string, bool) {
	for _, part := range strings.Split(gormTag, ";") {
		part = strings.TrimSpace(part)
		if strings.HasPrefix(part, "default:") {
			return strings.TrimSpace(strings.TrimPrefix(part, "default:")), true
		}
	}
	return "", false
}

func isZeroDefaultLiteral(raw string, typeName string) bool {
	val := strings.Trim(strings.TrimSpace(raw), "'\"")
	if typeName == "bool" {
		return strings.EqualFold(val, "false") || val == "0"
	}
	n, err := strconv.ParseInt(val, 10, 64)
	return err == nil && n == 0
}

// TestModelTagsNoNonZeroDefaultOnNonPointerZeroableFields prevents GORM v1.25's
// silent zero-value override bug: during Create(&struct), any non-pointer bool or
// integer field with a non-zero `default:` tag (e.g. default:1, default:20,
// default:true) has its Go zero value (0 / false) overwritten by GORM even when
// explicitly listed in Select(...).
func TestModelTagsNoNonZeroDefaultOnNonPointerZeroableFields(t *testing.T) {
	zeroableTypes := map[string]bool{
		"bool": true,
		"int":  true, "int8": true, "int16": true, "int32": true, "int64": true,
		"uint": true, "uint8": true, "uint16": true, "uint32": true, "uint64": true,
	}
	// Only allow fields where Go's zero value is genuinely invalid and must
	// always be promoted to the DB default on Create.
	allowlist := map[string]string{
		"Message.EmbeddingRevision": "embedding_revision starts at 1 NOT NULL; 0 is never a valid revision",
	}

	fset := token.NewFileSet()
	pkgs, err := parser.ParseDir(fset, ".", func(info fs.FileInfo) bool {
		return !strings.HasSuffix(info.Name(), "_test.go")
	}, 0)
	if err != nil {
		t.Fatalf("parse internal/models: %v", err)
	}
	checkedStructs := 0
	for _, pkg := range pkgs {
		for fileName, file := range pkg.Files {
			for _, decl := range file.Decls {
				gd, ok := decl.(*ast.GenDecl)
				if !ok {
					continue
				}
				for _, spec := range gd.Specs {
					ts, ok := spec.(*ast.TypeSpec)
					if !ok || !ts.Name.IsExported() {
						continue
					}
					st, ok := ts.Type.(*ast.StructType)
					if !ok || st.Fields == nil {
						continue
					}
					hasGormField := false
					for _, field := range st.Fields.List {
						if field.Tag == nil {
							continue
						}
						rawTag, err := strconv.Unquote(field.Tag.Value)
						if err != nil {
							continue
						}
						gormTag := reflect.StructTag(rawTag).Get("gorm")
						if gormTag == "" {
							continue
						}
						hasGormField = true
						ident, isIdent := field.Type.(*ast.Ident)
						if !isIdent || !zeroableTypes[ident.Name] {
							continue
						}
						defVal, hasDef := parseGormDefault(gormTag)
						if !hasDef || isZeroDefaultLiteral(defVal, ident.Name) {
							continue
						}
						for _, name := range field.Names {
							key := ts.Name.Name + "." + name.Name
							if _, allowed := allowlist[key]; allowed {
								continue
							}
							pos := fset.Position(field.Pos())
							t.Errorf("%s (%s:%d): non-pointer %s field has non-zero gorm default:%s; "+
								"GORM Create(&struct) silently overwrites Go zero values even with .Select(...). "+
								"Remove the non-zero default tag or use a pointer type.",
								key, filepath.Base(fileName), pos.Line, ident.Name, defVal)
						}
					}
					if hasGormField {
						checkedStructs++
					}
				}
			}
		}
	}
	if checkedStructs < 10 {
		t.Fatalf("expected at least 10 GORM model structs scanned, got %d", checkedStructs)
	}
}

// TestRepoNoRecurringDBAntiPatterns scans non-test Go source files for known
// SQL/GORM anti-patterns that previously caused tenant isolation bypasses,
// broken index usage, or redundant scans.
func TestRepoNoRecurringDBAntiPatterns(t *testing.T) {
	root, err := filepath.Abs(filepath.Join("..", ".."))
	if err != nil {
		t.Fatalf("resolve repo root: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root, "go.mod")); err != nil {
		t.Fatalf("expected go.mod at repo root %s: %v", root, err)
	}

	patterns := []struct {
		name string
		re   *regexp.Regexp
	}{
		{
			name: "ineffective .Limit(1).Count(...) — use .Select(\"1\").Limit(1).Take(&exists) + models.IsNotFound(err)",
			re:   regexp.MustCompile(`\.Limit\(\s*1\s*\)\s*\.\s*Count\(`),
		},
		{
			name: "coalesce(next_retry_at...) wraps indexed column — use (next_retry_at IS NULL OR next_retry_at <= ...)",
			re:   regexp.MustCompile(`(?i)coalesce\(\s*(?:[a-z_]+\.)?next_retry_at\b`),
		},
		{
			name: "strpos(coalesce(...)) cannot use trgm/bigram indexes — use LIKE / weibogroup_text_bigrams",
			re:   regexp.MustCompile(`(?i)strpos\(\s*coalesce\(`),
		},
		{
			name: "unqualified ownerAccountExistsSubq(..., \"account_id\") causes PG inner column shadowing — qualify table/alias",
			re:   regexp.MustCompile(`ownerAccountExistsSubq\([^)]*,\s*"account_id"\s*\)`),
		},
		{
			name: "AdvisoryXactLockShared interpolates raw keyExpr — use parameterized AdvisoryXactLockHash* helpers",
			re:   regexp.MustCompile(`AdvisoryXactLockShared\(`),
		},
	}

	var scanned int
	err = filepath.WalkDir(root, func(path string, d fs.DirEntry, walkErr error) error {
		if walkErr != nil {
			return walkErr
		}
		name := d.Name()
		if d.IsDir() {
			if strings.HasPrefix(name, ".") || name == "vendor" || name == "node_modules" || name == "dist" {
				return filepath.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(name, ".go") || strings.HasSuffix(name, "_test.go") {
			return nil
		}
		data, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		scanned++
		src := string(data)
		rel, _ := filepath.Rel(root, path)
		for _, p := range patterns {
			if loc := p.re.FindStringIndex(src); loc != nil {
				line := 1 + strings.Count(src[:loc[0]], "\n")
				t.Errorf("%s:%d: forbidden DB/GORM pattern (%s)", rel, line, p.name)
			}
		}
		return nil
	})
	if err != nil {
		t.Fatalf("walk repo: %v", err)
	}
	if scanned < 20 {
		t.Fatalf("expected at least 20 Go source files scanned, got %d", scanned)
	}
}
