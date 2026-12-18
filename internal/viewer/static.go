package viewer

import (
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"

	whatwg "github.com/nlnwa/whatwg-url/url"

	"weibogroup/internal/jsvalue"
)

const htmlCache = "no-store, no-cache, must-revalidate"

func callback(v string) string {
	v = jsvalue.Trim(v)
	if !strings.HasPrefix(v, "/") || strings.HasPrefix(v, "//") || strings.Contains(v, "\\") || strings.IndexFunc(v, func(c rune) bool { return c < 32 || c == 127 }) >= 0 {
		return "/"
	}
	const origin = "https://callback.invalid"
	u, err := whatwg.ParseRef(origin, v)
	if err != nil || u.Hostname() != "callback.invalid" || u.Scheme() != "https" {
		return "/"
	}
	path, err := url.PathUnescape(u.Pathname())
	if err != nil || strings.Contains(path, "\\") || u.Pathname() == "/login" || strings.HasPrefix(u.Pathname(), "/login/") {
		return "/"
	}
	return u.Pathname() + u.Search() + u.Hash()
}

func redirect(w http.ResponseWriter, location string) {
	w.Header().Set("Location", location)
	w.WriteHeader(302)
}

func (s *Server) static(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Path
	name := strings.TrimPrefix(path, "/")
	admin := path == "/admin" || path == "/admin.html" || strings.HasPrefix(path, "/admin/")
	if path == "/" || path == "/index.html" || admin || path == "/login" {
		owner, err := s.session(r)
		if err != nil {
			send(w, 500, object{"error": "Internal server error"})
			return
		}
		w.Header().Set("Cache-Control", htmlCache)
		if path == "/login" {
			if owner != "" {
				redirect(w, callback(viewerQuery(r.URL).Get("callback")))
				return
			}
		} else if owner == "" {
			redirect(w, "/login?callback="+formValue(callback(r.URL.RequestURI())))
			return
		}
		name = "index.html"
		if admin {
			name = "admin.html"
		}
	}
	s.file(w, r, s.public, name, "", true)
}

func (s *Server) serveDocs(w http.ResponseWriter, r *http.Request) {
	p := strings.TrimPrefix(r.URL.Path, "/api/docs")
	var file, typ string
	switch p {
	case "":
		file = "index.html"
	case "/":
		file = "index-slash.html"
	case "/json", "/openapi.json":
		file = "openapi.json"
		typ = "application/json; charset=utf-8"
	case "/yaml", "/openapi.yaml":
		file = "openapi.yaml"
		typ = "application/x-yaml"
	case "/static/index.html":
		redirect(w, "/api/docs/")
		return
	default:
		if !strings.HasPrefix(p, "/static/") {
			send(w, 404, object{"error": "Not found"})
			return
		}
		file = strings.TrimPrefix(p, "/")
	}
	if !strings.HasPrefix(file, "static/") || file == "static/swagger-initializer.js" {
		f, err := os.Open(filepath.Join(s.docs, file))
		if err != nil {
			send(w, 404, object{"error": "Not found"})
			return
		}
		defer f.Close()
		st, err := f.Stat()
		if err != nil {
			send(w, 500, object{"error": "Internal server error"})
			return
		}
		if typ == "" {
			typ = "text/html; charset=utf-8"
			if strings.HasSuffix(file, ".js") {
				typ = "application/javascript; charset=utf-8"
			}
		}
		w.Header().Set("Content-Type", typ)
		w.Header().Set("Content-Length", strconv.FormatInt(st.Size(), 10))
		if r.Method != "HEAD" {
			_, _ = io.Copy(w, f)
		}
		return
	}
	s.file(w, r, s.docs, file, typ, false)
}

func (s *Server) file(w http.ResponseWriter, r *http.Request, dir, name, typ string, cache bool) {
	root, err := os.OpenRoot(dir)
	if err != nil {
		fileMissing(w, cache)
		return
	}
	defer root.Close()
	// URL paths use forward slashes even when the filesystem uses backslashes.
	local, err := filepath.Localize(name)
	if err != nil {
		fileMissing(w, cache)
		return
	}
	f, err := root.Open(local)
	if err != nil {
		fileMissing(w, cache)
		return
	}
	defer f.Close()
	st, err := f.Stat()
	if err != nil || !st.Mode().IsRegular() {
		fileMissing(w, cache)
		return
	}
	if typ == "" {
		typ = mime.TypeByExtension(filepath.Ext(name))
		if strings.HasSuffix(name, ".js") {
			typ = "application/javascript; charset=utf-8"
		}
	}
	if typ != "" {
		w.Header().Set("Content-Type", typ)
	}
	if cache {
		if strings.HasSuffix(name, ".html") {
			w.Header().Set("Cache-Control", htmlCache)
		} else {
			w.Header().Set("Cache-Control", "public, max-age=31536000, immutable")
		}
	} else {
		w.Header().Set("Cache-Control", "public, max-age=0")
	}
	w.Header().Set("ETag", fmt.Sprintf(`W/"%x-%x"`, st.Size(), st.ModTime().Round(time.Millisecond).UnixMilli()))
	http.ServeContent(w, r, name, st.ModTime(), f)
}

func fileMissing(w http.ResponseWriter, public bool) {
	if !public {
		send(w, 404, object{"error": "Not found"})
		return
	}
	w.Header().Set("Content-Type", "text/plain; charset=utf-8")
	w.Header().Set("Content-Length", "9")
	w.WriteHeader(404)
	_, _ = io.WriteString(w, "Not found")
}

func formValue(s string) string {
	return strings.NewReplacer("~", "%7E", "%2A", "*").Replace(url.QueryEscape(s))
}
