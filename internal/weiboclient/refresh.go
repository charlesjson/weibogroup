package weiboclient

import (
	"context"
	"crypto/rand"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"
)

// RefreshMode selects the pure-HTTP session refresh strategy.
type RefreshMode string

const (
	RefreshPeriodic RefreshMode = "periodic"
	RefreshRecovery RefreshMode = "recovery"
)

const (
	weiboHomeURL         = "https://weibo.com/"
	weiboHotTimelineURL  = "https://weibo.com/ajax/feed/hottimeline?refresh=2&group_id=102803&containerid=102803&extparam=discover%7Cnew_feed&max_id=0&count=10"
	weiboStatusShowURL   = "https://weibo.com/ajax/statuses/show?id="
	maxRefreshBrowsePost = 2
	maxRefreshHops       = 6
)

var validMblogID = regexp.MustCompile(`^[A-Za-z0-9]{4,32}$`)

// RefreshOptions configures an HTTP cookie-refresh transaction.
type RefreshOptions struct {
	Mode        RefreshMode
	BrowsePosts *bool
	PauseMin    time.Duration
	PauseMax    time.Duration
	NoPause     bool
}

// RefreshResult summarizes the verified outcome and sanitized cookie diff of Refresh.
type RefreshResult struct {
	Primary          any        `json:"primary"`
	Refreshed        bool       `json:"refreshed"`
	Mode             string     `json:"mode"`
	BrowsedPosts     int        `json:"browsedPosts"`
	CookieDiff       CookieDiff `json:"cookieDiff"`
	WbpsessExpiresAt int64      `json:"wbpsessExpiresAt,omitempty"`
}

func refreshAllowedHost(host string) bool {
	if LoginHost(host) {
		return true
	}
	switch strings.ToLower(host) {
	case "weibo.cn", "m.weibo.cn":
		return true
	}
	return false
}

// Refresh executes a transactional pure-HTTP cookie refresh in an isolated
// staged jar, sliding WBPSESS/XSRF-TOKEN lifetimes without letting a failed
// login redirect wipe live SUB/SUBP credentials.
func (s *Session) Refresh(ctx context.Context, opts RefreshOptions) (*RefreshResult, error) {
	s.refreshMu.Lock()
	defer s.refreshMu.Unlock()

	if s.uid == "" {
		return nil, ErrAuth
	}
	mode := opts.Mode
	if mode == "" {
		mode = RefreshPeriodic
	}
	browsePosts := mode == RefreshPeriodic
	if opts.BrowsePosts != nil {
		browsePosts = *opts.BrowsePosts
	}
	pauseMin := opts.PauseMin
	pauseMax := opts.PauseMax
	if !opts.NoPause && pauseMin == 0 && pauseMax == 0 && browsePosts {
		pauseMin = 1 * time.Second
		pauseMax = 3 * time.Second
	}

	stagedJar, baseline := s.jar.cloneWithBaseline()
	stagedClient := &http.Client{
		Transport: s.client.Transport,
		Jar:       stagedJar,
		Timeout:   20 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
	staged := &Session{
		client: stagedClient,
		jar:    stagedJar,
		uid:    s.uid,
	}

	// Step A: Visit weibo.com homepage (refreshes WBPSESS & XSRF-TOKEN).
	if err := staged.followRefreshPage(ctx, weiboHomeURL, weiboHomeURL, maxRefreshHops); err != nil {
		return nil, err
	}

	// Step B: Periodic mode emulates feed/post browsing via pure AJAX endpoints.
	browsed := 0
	if browsePosts {
		var err error
		browsed, err = staged.browseTimelinePosts(ctx, pauseMin, pauseMax)
		if err == ErrAuth || err == ErrRisk {
			return nil, err
		}
	}

	// Step C: Refresh api.weibo.com/chat context.
	if err := staged.followRefreshPage(ctx, ChatURL, weiboHomeURL, 4); err == ErrAuth || err == ErrRisk {
		return nil, err
	}

	// Step D: Validate identity before committing any staged cookie mutations.
	primary, err := staged.Verify(ctx, s.uid)
	if err != nil {
		return nil, err
	}

	// Step E: Atomically commit changed/added cookies into the live jar.
	diff, changed := s.jar.applyStagedDelta(baseline, stagedJar)
	return &RefreshResult{
		Primary:          primary,
		Refreshed:        changed,
		Mode:             string(mode),
		BrowsedPosts:     browsed,
		CookieDiff:       diff,
		WbpsessExpiresAt: s.jar.WbpsessExpiresAt(),
	}, nil
}

func (s *Session) followRefreshPage(ctx context.Context, startURL, referer string, maxHops int) error {
	cur := startURL
	for hop := 0; hop <= maxHops; hop++ {
		req, err := http.NewRequestWithContext(ctx, http.MethodGet, cur, nil)
		if err != nil {
			return ErrMalformed
		}
		req.Header.Set("User-Agent", BrowserUserAgent())
		req.Header.Set("Accept", "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8")
		req.Header.Set("Referer", referer)

		resp, err := s.client.Do(req)
		if err != nil {
			if errors.Is(err, context.DeadlineExceeded) {
				return ErrTimeout
			}
			return ErrNetwork
		}
		body, readErr := io.ReadAll(io.LimitReader(resp.Body, 32<<10))
		resp.Body.Close()

		if resp.StatusCode >= 400 {
			return Refusal(resp.StatusCode, body)
		}
		if resp.StatusCode >= 300 && resp.StatusCode < 400 {
			loc, locErr := resp.Location()
			if locErr != nil || loc == nil {
				return ErrNetwork
			}
			if !loc.IsAbs() {
				loc = req.URL.ResolveReference(loc)
			}
			if loc.Scheme != "https" || loc.User != nil || !refreshAllowedHost(loc.Hostname()) {
				return ErrRisk
			}
			// Guard against Weibo login redirects that emit SUB/SUBP Max-Age=-1
			// deletion headers, and classify risk challenges explicitly.
			if redirectErr := classifyRefreshRedirect(loc); redirectErr != nil {
				return redirectErr
			}
			if hop == maxHops {
				return ErrRisk
			}
			referer = cur
			cur = loc.String()
			continue
		}
		if readErr != nil {
			return ErrNetwork
		}
		// Do not run IdentityPageError on 200 HTML shells for weibo.com or /chat:
		// valid SPA shells reference strings like "captcha" in frontend JS configs.
		// Redirect classification above plus final Step D Verify(ctx, s.uid)
		// authoritatively guard against login/challenge pages before committing.
		return nil
	}
	return ErrRisk
}

func classifyRefreshRedirect(loc *url.URL) error {
	host := strings.ToLower(loc.Hostname())
	path := strings.ToLower(loc.Path)
	if host == "passport.weibo.com" || host == "passport.weibo.cn" {
		return classifyPassportRedirect(loc)
	}
	if strings.Contains(path, "visitor") || strings.Contains(path, "captcha") {
		return ErrRisk
	}
	if path == "/login.php" || strings.HasSuffix(path, "/login.php") || strings.Contains(path, "/sso/signin") {
		return ErrAuth
	}
	return nil
}

func (s *Session) browseTimelinePosts(ctx context.Context, pauseMin, pauseMax time.Duration) (int, error) {
	b, r, err := s.Call(ctx, http.MethodGet, weiboHotTimelineURL, "")
	if err != nil {
		return 0, err
	}
	if r.StatusCode >= 300 {
		if loc, _ := r.Location(); loc != nil {
			if redirectErr := classifyRefreshRedirect(loc); redirectErr != nil {
				return 0, redirectErr
			}
		}
		return 0, ErrNetwork
	}
	v, err := ParseJSON(b)
	if err != nil {
		return 0, nil
	}
	root := Object(v)
	if root == nil {
		return 0, nil
	}
	if err := UpstreamError(root); err == ErrAuth || err == ErrRisk {
		return 0, err
	}
	statuses, _ := root["statuses"].([]any)
	visited := 0
	for _, rawItem := range statuses {
		if visited >= maxRefreshBrowsePost {
			break
		}
		if ctx.Err() != nil {
			break
		}
		item := Object(rawItem)
		if item == nil {
			continue
		}
		mblogid, _ := item["mblogid"].(string)
		if !validMblogID.MatchString(mblogid) {
			continue
		}
		if pause := randomPause(pauseMin, pauseMax); pause > 0 {
			if !sleepCtx(ctx, pause) {
				break
			}
		}
		postURL := weiboStatusShowURL + url.QueryEscape(mblogid)
		pb, pr, perr := s.Call(ctx, http.MethodGet, postURL, "")
		if perr != nil {
			if perr == ErrAuth || perr == ErrRisk {
				return visited, perr
			}
			continue
		}
		if pr.StatusCode == http.StatusOK {
			if pv, pErr := ParseJSON(pb); pErr == nil {
				if uErr := UpstreamError(Object(pv)); uErr == ErrAuth || uErr == ErrRisk {
					return visited, uErr
				}
			}
			visited++
		}
	}
	return visited, nil
}

func randomPause(min, max time.Duration) time.Duration {
	if max <= 0 {
		return 0
	}
	if min < 0 {
		min = 0
	}
	if max <= min {
		return min
	}
	span := max - min
	n, err := rand.Int(rand.Reader, big.NewInt(int64(span)))
	if err != nil {
		return min
	}
	return min + time.Duration(n.Int64())
}
