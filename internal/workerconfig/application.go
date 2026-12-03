package workerconfig

import (
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
	_ "time/tzdata"

	"golang.org/x/net/idna"
	"gopkg.in/yaml.v3"
)

// Application is the shared configuration of the archive viewer and collector.
// Load continues to implement the distinct file/env/LazyCat rules of the three existing workers.
type Application struct {
	Config                   `yaml:",inline"`
	ChatURL                  string `json:"chatUrl" yaml:"chatUrl"`
	ProfileDir               string `json:"profileDir" yaml:"profileDir"`
	ProfilesRootDir          string `json:"profilesRootDir" yaml:"profilesRootDir"`
	CaptureDir               string `json:"captureDir" yaml:"captureDir"`
	PollIntervalMS           int    `json:"pollIntervalMs" yaml:"pollIntervalMs"`
	ContactSyncIntervalMS    int    `json:"contactSyncIntervalMs" yaml:"contactSyncIntervalMs"`
	RealtimeEnabled          bool   `json:"realtimeEnabled" yaml:"realtimeEnabled"`
	RealtimeConnectTimeoutMS int    `json:"realtimeConnectTimeoutMs" yaml:"realtimeConnectTimeoutMs"`
	HistoryScrollPages       int    `json:"historyScrollPages" yaml:"historyScrollPages"`
	QueryCount               int    `json:"queryCount" yaml:"queryCount"`
	RedisURL                 string `json:"redisUrl,omitempty" yaml:"redisUrl"`
	RedisChannel             string `json:"redisChannel" yaml:"redisChannel"`
	RedisConnectTimeoutMS    int    `json:"redisConnectTimeoutMs" yaml:"redisConnectTimeoutMs"`
	RegistrationEnabled      bool   `json:"registrationEnabled" yaml:"-"`
}

const DefaultRedisChannel = "weibogroup:group-updates"

func firstNonempty(values ...string) string {
	for _, v := range values {
		if v != "" {
			return v
		}
	}
	return ""
}

// LoadApplication uses the explicit path (or WEIBO_CHAT_CONFIG), then the same
// relative fallback paths as the released TS entry points. Paths in the file
// remain relative to the process working directory.
func LoadApplication(path string) (Application, error) {
	cfg := Application{
		Config:                   Config{WebPort: 8787},
		PollIntervalMS:           15000,
		ContactSyncIntervalMS:    900000,
		RealtimeEnabled:          true,
		RealtimeConnectTimeoutMS: 30000,
		HistoryScrollPages:       30,
		QueryCount:               20,
		RedisConnectTimeoutMS:    2000,
		RegistrationEnabled:      true,
	}
	var raw struct {
		Application  `yaml:",inline"`
		Registration any `json:"registrationEnabled" yaml:"registrationEnabled"`
		Accounts     any `json:"accounts" yaml:"accounts"`
		TargetGroups any `json:"targetGroups" yaml:"targetGroups"`
		LLM          struct {
			Protocol string `json:"protocol" yaml:"protocol"`
		} `json:"llm" yaml:"llm"`
	}
	raw.Application = cfg
	found := false
	for _, name := range append([]string{firstNonempty(path, os.Getenv("WEIBO_CHAT_CONFIG"))}, configPaths[:]...) {
		if name == "" {
			continue
		}
		data, err := os.ReadFile(name)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return cfg, fmt.Errorf("read config: %w", err)
		}
		if strings.HasSuffix(name, ".json") {
			err = json.Unmarshal(data, &raw)
		} else {
			err = yaml.Unmarshal(data, &raw)
		}
		if err != nil {
			return cfg, errors.New("invalid application configuration")
		}
		found = true
		break
	}
	if !found {
		return cfg, errors.New("no application config file found")
	}
	if raw.Accounts != nil || raw.TargetGroups != nil {
		return cfg, errors.New("static accounts/targetGroups config is no longer supported")
	}
	protocol := raw.LLM.Protocol
	if v, ok := os.LookupEnv("LLM_PROTOCOL"); ok {
		protocol = v
	}
	switch protocol {
	case "responses", "chat-completions", "anthropic-messages":
	default:
		return cfg, errors.New("LLM_PROTOCOL or llm.protocol must specify a supported protocol")
	}
	cfg = raw.Application
	cfg.DatabaseURL = firstNonempty(os.Getenv("WEIBO_CHAT_DB_URL"), cfg.DatabaseURL, defaultDatabaseURL)
	cfg.Timezone = firstNonempty(strings.TrimSpace(cfg.Timezone), defaultTimezone)
	if _, err := time.LoadLocation(cfg.Timezone); err != nil || cfg.Timezone == "Local" {
		return cfg, errors.New("invalid timezone")
	}
	cfg.ProfilesRootDir = firstNonempty(os.Getenv("WEIBO_PROFILES_DIR"), strings.TrimSpace(cfg.ProfilesRootDir), "profiles")
	cfg.ProfileDir = firstNonempty(cfg.ProfileDir, ".weibo-profile")
	cfg.CaptureDir = firstNonempty(cfg.CaptureDir, "captures")
	cfg.ChatURL = firstNonempty(cfg.ChatURL, "https://api.weibo.com/chat#/chat")
	if u, err := url.Parse(cfg.ChatURL); err != nil || !u.IsAbs() {
		return cfg, errors.New("invalid chatUrl")
	}
	if cfg.WebPort < 1 || cfg.WebPort > 65535 {
		return cfg, errors.New("invalid webPort")
	}
	public := firstNonempty(os.Getenv("WEIBOGROUP_PUBLIC_BASE_URL"), cfg.PublicBaseURL, fmt.Sprintf("http://localhost:%d", cfg.WebPort))
	var err error
	cfg.PublicBaseURL, err = normalizePublicURL(public)
	if err != nil {
		return cfg, err
	}
	if strings.TrimSpace(cfg.RedisURL) == "" {
		cfg.RedisURL = ""
	}
	if strings.TrimSpace(cfg.RedisChannel) == "" {
		cfg.RedisChannel = DefaultRedisChannel
	}
	registration := raw.Registration
	if v, ok := os.LookupEnv("REGISTRATION_ENABLED"); ok {
		registration = v
	}
	switch registration {
	case nil, true, 1, float64(1), "1", "true":
		cfg.RegistrationEnabled = true
	case false, 0, float64(0), "0", "false":
		cfg.RegistrationEnabled = false
	default:
		return cfg, errors.New("REGISTRATION_ENABLED must be one of true, false, 1, or 0")
	}
	if cfg.QueryCount < 1 || cfg.QueryCount > 50 {
		return cfg, errors.New("invalid queryCount")
	}
	if cfg.PollIntervalMS < 1000 || cfg.RealtimeConnectTimeoutMS < 1000 || cfg.ContactSyncIntervalMS < 60000 || cfg.ContactSyncIntervalMS > 86400000 {
		return cfg, errors.New("invalid collector interval or timeout")
	}
	return cfg, nil
}

func normalizePublicURL(value string) (string, error) {
	u, err := url.Parse(strings.TrimSpace(value))
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Hostname() == "" || u.User != nil || u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("invalid publicBaseUrl")
	}
	host := strings.ToLower(u.Hostname())
	if !strings.Contains(host, ":") {
		host, err = idna.Lookup.ToASCII(host)
		if err != nil {
			return "", errors.New("invalid publicBaseUrl host")
		}
	}
	port := u.Port()
	if port != "" {
		number, err := strconv.ParseUint(port, 10, 16)
		if err != nil {
			return "", errors.New("invalid publicBaseUrl port")
		}
		port = strconv.FormatUint(number, 10)
	}
	if (u.Scheme == "http" && port == "80") || (u.Scheme == "https" && port == "443") {
		port = ""
	}
	if port != "" {
		u.Host = net.JoinHostPort(host, port)
	} else if strings.Contains(host, ":") {
		u.Host = "[" + host + "]"
	} else {
		u.Host = host
	}
	escaped := u.EscapedPath()
	if !strings.HasSuffix(escaped, "/") {
		escaped += "/"
	}
	u.Path, _ = url.PathUnescape(escaped)
	u.RawPath = escaped
	return u.ResolveReference(&url.URL{Path: u.Path, RawPath: u.RawPath}).String(), nil
}
