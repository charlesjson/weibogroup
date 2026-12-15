// Command weibogroup-lazycat-init initializes LazyCat container directories,
// publishes default settings, waits for optional data migration and PostgreSQL
// readiness, and execs the target Go service.
package main

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"os/signal"
	"path/filepath"
	"regexp"
	"strings"
	"syscall"
	"time"

	"weibogroup/internal/workerconfig"
)

var importedEnvPattern = regexp.MustCompile(`^(LLM_|EMBEDDING_|SEMANTIC_SEARCH_ENABLED$|REGISTRATION_ENABLED$)`)

func defaultSettings() map[string]any {
	return map[string]any{
		"chatUrl":               "https://api.weibo.com/chat#/chat",
		"captureDir":            "/app/data/captures",
		"pollIntervalMs":        15000,
		"contactSyncIntervalMs": 900000,
		"realtimeEnabled":       true,
		"historyScrollPages":    30,
		"queryCount":            20,
		"headless":              true,
		"chromiumArgs":          []string{"--no-sandbox", "--disable-dev-shm-usage"},
		"registrationEnabled":   true,
		"timezone":              "Asia/Shanghai",
		"llm": map[string]any{
			"protocol":             "responses",
			"requestTimeoutMs":     60000,
			"maxResponseBytes":     2097152,
			"maxMessages":          2000,
			"maxInputCharacters":   1050000,
			"maxOutputTokens":      384000,
			"requestsPerWindow":    10,
			"rateLimitWindowSeconds": 60,
			"maxConcurrentRequests": 2,
			"maxQueuedJobsPerUser": 8,
		},
	}
}

func publishJSON(path string, value any) error {
	data, err := json.MarshalIndent(value, "", "  ")
	if err != nil {
		return err
	}
	data = append(data, '\n')
	var suffix [8]byte
	if _, err := rand.Read(suffix[:]); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%s.tmp", path, hex.EncodeToString(suffix[:]))
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	defer func() {
		_ = os.Remove(tmp)
	}()
	if err := os.Link(tmp, path); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	return nil
}

func pathExists(path string) (bool, error) {
	_, err := os.Stat(path)
	if err == nil {
		return true, nil
	}
	if errors.Is(err, os.ErrNotExist) {
		return false, nil
	}
	return false, err
}

func waitForMigration(ctx context.Context, service string) error {
	if os.Getenv("WEIBOGROUP_MIGRATION_MODE") == "false" {
		return nil
	}
	marker := "/app/data/.workers-ready"
	if service == "viewer" {
		marker = "/app/data/.viewer-ready"
	}
	ready, err := pathExists(marker)
	if err != nil {
		return err
	}
	if ready {
		return nil
	}
	fmt.Printf("[%s] Waiting for validated data migration\n", service)

	var srv *http.Server
	if service == "viewer" {
		mux := http.NewServeMux()
		mux.HandleFunc("/health/ready", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`{"ok":false,"migrationPending":true}`))
		})
		mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "text/html; charset=utf-8")
			w.Header().Set("Cache-Control", "no-store")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write([]byte(`<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>WeiboGroup</title><body><h1>WeiboGroup 已安装</h1><p>正在等待导入已有数据，导入完成后即可使用。</p></body></html>`))
		})
		srv = &http.Server{
			Addr:              "0.0.0.0:8787",
			Handler:           mux,
			ReadHeaderTimeout: 5 * time.Second,
		}
		go func() {
			_ = srv.ListenAndServe()
		}()
	}

	ticker := time.NewTicker(time.Second)
	defer ticker.Stop()
	for {
		ready, err := pathExists(marker)
		if err != nil {
			if srv != nil {
				_ = srv.Shutdown(context.Background())
			}
			return err
		}
		if ready {
			break
		}
		select {
		case <-ctx.Done():
			if srv != nil {
				_ = srv.Shutdown(context.Background())
			}
			return nil
		case <-ticker.C:
		}
	}
	if srv != nil {
		_ = srv.Shutdown(context.Background())
	}
	return nil
}

func buildRuntimeConfig(settings map[string]any, pgHost, pgPassword, redisURL, publicBaseURL string) map[string]any {
	cfg := make(map[string]any, len(settings)+10)
	for k, v := range settings {
		cfg[k] = v
	}
	llm := map[string]any{"protocol": "responses"}
	if existing, ok := settings["llm"].(map[string]any); ok {
		for k, v := range existing {
			llm[k] = v
		}
	}
	cfg["llm"] = llm
	if pgHost == "" {
		pgHost = "postgres"
	}
	if redisURL == "" {
		redisURL = "redis://redis:6379"
	}
	var effectivePublicBaseURL any = publicBaseURL
	if publicBaseURL == "" {
		effectivePublicBaseURL = settings["publicBaseUrl"]
	}
	dbURL := url.URL{
		Scheme: "postgresql",
		Host:   net.JoinHostPort(pgHost, "5432"),
		User:   url.UserPassword("postgres", pgPassword),
		Path:   "/weibogroup",
	}
	cfg["databaseUrl"] = dbURL.String()
	cfg["redisUrl"] = redisURL
	cfg["profilesRootDir"] = "/app/profiles"
	cfg["profileDir"] = "/app/profiles/legacy"
	cfg["captureDir"] = "/app/data/captures"
	cfg["webPort"] = 8787
	cfg["headless"] = true
	cfg["chromiumArgs"] = []string{"--no-sandbox", "--disable-dev-shm-usage"}
	cfg["publicBaseUrl"] = effectivePublicBaseURL
	return cfg
}

func loadImportedEnv(path string) (map[string]string, error) {
	ok, err := pathExists(path)
	if err != nil || !ok {
		return nil, err
	}
	raw, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	var saved map[string]any
	if err := json.Unmarshal(raw, &saved); err != nil {
		return nil, err
	}
	out := make(map[string]string)
	for k, v := range saved {
		if str, ok := v.(string); ok && importedEnvPattern.MatchString(k) {
			out[k] = str
		}
	}
	return out, nil
}

func mergeEnvironment(base []string, extra map[string]string) []string {
	envMap := make(map[string]string, len(base)+len(extra))
	order := make([]string, 0, len(base)+len(extra))
	for _, entry := range base {
		k, v, found := strings.Cut(entry, "=")
		if !found {
			continue
		}
		if _, exists := envMap[k]; !exists {
			order = append(order, k)
		}
		envMap[k] = v
	}
	for k, v := range extra {
		if _, exists := envMap[k]; !exists {
			order = append(order, k)
		}
		envMap[k] = v
	}
	result := make([]string, 0, len(order))
	for _, k := range order {
		result = append(result, k+"="+envMap[k])
	}
	return result
}

func waitForDatabase(ctx context.Context, service, dsn string) error {
	for attempt := 1; ctx.Err() == nil; attempt++ {
		probeCtx, cancel := context.WithTimeout(ctx, 2*time.Second)
		db, err := workerconfig.OpenDB(dsn, "lazycat-init")
		if err == nil {
			var one int
			err = db.QueryRowContext(probeCtx, "SELECT 1").Scan(&one)
			_ = db.Close()
		}
		cancel()
		if err == nil {
			return nil
		}
		if attempt == 1 || attempt%10 == 0 {
			fmt.Fprintf(os.Stderr, "[%s] waiting for database readiness (attempt %d)\n", service, attempt)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(2 * time.Second):
		}
	}
	return nil
}

func resolveTrustedIngress(ctx context.Context, rawIPs, host string, lookup func(context.Context, string) ([]string, error)) string {
	seen := make(map[string]bool)
	var ips []string
	addIP := func(raw string) {
		raw = strings.TrimSpace(raw)
		if raw == "" {
			return
		}
		parsed := net.ParseIP(raw)
		if parsed == nil {
			return
		}
		norm := parsed.String()
		if !seen[norm] {
			seen[norm] = true
			ips = append(ips, norm)
		}
	}
	for _, part := range strings.Split(rawIPs, ",") {
		addIP(part)
	}
	host = strings.TrimSpace(host)
	if host != "" && lookup != nil {
		for attempt := 0; attempt < 5; attempt++ {
			addrs, err := lookup(ctx, host)
			if err == nil && len(addrs) > 0 {
				for _, addr := range addrs {
					addIP(addr)
				}
				break
			}
			if attempt < 4 {
				select {
				case <-ctx.Done():
					return strings.Join(ips, ",")
				case <-time.After(500 * time.Millisecond):
				}
			}
		}
	}
	return strings.Join(ips, ",")
}

func run(ctx context.Context) error {
	if len(os.Args) < 2 {
		return errors.New("specify a supported LazyCat service")
	}
	service := os.Args[1]
	if service != "viewer" && service != "collector" {
		return errors.New("specify a supported LazyCat service")
	}

	isRoot := os.Getuid() == 0
	for _, dir := range []string{"config", "data", "profiles", filepath.Join("logs", service)} {
		p := filepath.Join("/app", dir)
		if err := os.MkdirAll(p, 0o755); err != nil {
			return err
		}
		if isRoot {
			if err := os.Chown(p, 1000, 1000); err != nil {
				return err
			}
		}
	}
	if isRoot {
		if err := syscall.Setgid(1000); err != nil {
			return err
		}
		if err := syscall.Setuid(1000); err != nil {
			return err
		}
	}

	const settingsPath = "/app/config/settings.json"
	if err := publishJSON(settingsPath, defaultSettings()); err != nil {
		return err
	}

	if err := waitForMigration(ctx, service); err != nil {
		return err
	}
	if ctx.Err() != nil {
		return nil
	}

	rawSettings, err := os.ReadFile(settingsPath)
	if err != nil {
		return err
	}
	var settings map[string]any
	if err := json.Unmarshal(rawSettings, &settings); err != nil {
		return err
	}

	importedEnv, err := loadImportedEnv("/app/config/runtime-env.json")
	if err != nil {
		return err
	}

	password := os.Getenv("PGPASSWORD")
	if password == "" {
		return errors.New("missing runtime database password")
	}
	cfg := buildRuntimeConfig(
		settings,
		os.Getenv("PGHOST"),
		password,
		os.Getenv("REDIS_URL"),
		os.Getenv("WEIBOGROUP_PUBLIC_BASE_URL"),
	)
	runtimePath := fmt.Sprintf("/app/config/runtime-%s.json", service)
	runtimeBytes, err := json.MarshalIndent(cfg, "", "  ")
	if err != nil {
		return err
	}
	runtimeBytes = append(runtimeBytes, '\n')
	if err := os.WriteFile(runtimePath, runtimeBytes, 0o600); err != nil {
		return err
	}

	dsn, _ := cfg["databaseUrl"].(string)
	if err := waitForDatabase(ctx, service, dsn); err != nil {
		return err
	}
	if ctx.Err() != nil {
		return nil
	}

	if importedEnv == nil {
		importedEnv = make(map[string]string)
	}
	importedEnv["WEIBO_CHAT_CONFIG"] = runtimePath
	importedEnv["SERVICE_NAME"] = service
	importedEnv["LOG_DIR"] = "/app/logs/" + service

	var binary string
	var args []string
	if service == "viewer" {
		binary = "/app/bin/weibogroup-viewer"
		args = []string{
			binary,
			"-host", "0.0.0.0",
			"-config", runtimePath,
			"-public", "/app/public",
			"-docs", "/app/assets/viewer-docs",
			"-export-dir", "/app/data/exports",
		}
		trustedIngress := resolveTrustedIngress(
			ctx,
			os.Getenv("WEIBOGROUP_TRUSTED_INGRESS"),
			os.Getenv("WEIBOGROUP_TRUSTED_INGRESS_HOST"),
			(&net.Resolver{}).LookupHost,
		)
		if trustedIngress != "" {
			args = append(args, "-trusted-ingress", trustedIngress)
		}
	} else {
		binary = "/app/bin/weibogroup-collector"
		args = []string{binary, "-config", runtimePath}
	}
	fmt.Fprintf(os.Stderr, "[%s] starting %s\n", service, binary)
	return syscall.Exec(binary, args, mergeEnvironment(os.Environ(), importedEnv))
}

func main() {
	ctx, stop := signal.NotifyContext(context.Background(), syscall.SIGTERM, syscall.SIGINT)
	defer stop()
	if err := run(ctx); err != nil {
		// Runtime configuration can contain credentials; never log its contents.
		fmt.Fprintln(os.Stderr, "LazyCat initialization failed; check service, mounts, settings.json, and database environment")
		os.Exit(1)
	}
}
