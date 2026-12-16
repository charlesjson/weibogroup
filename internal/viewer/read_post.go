package viewer

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
	"weibogroup/internal/weiboclient"
)

var (
	midDigitPattern     = regexp.MustCompile(`^[1-9]\d{0,19}$`)
	tcnPathPattern      = regexp.MustCompile(`^/[a-zA-Z0-9]{1,32}/?$`)
	desktopPostPattern  = regexp.MustCompile(`^/\d{1,20}/([A-Za-z0-9]{1,12})/?$`)
	detailPostPattern   = regexp.MustCompile(`^/(?:status|detail)/([A-Za-z0-9]{1,20})/?$`)
	unfoldSuffixPattern = regexp.MustCompile(`展开全文\s*$`)
	weiboWebHosts       = map[string]bool{
		"weibo.com":     true,
		"www.weibo.com": true,
		"m.weibo.cn":    true,
		"m.weibo.com":   true,
	}
)

type postTargetInfo struct {
	URL string
	Mid string
}

type archivedPostRecord struct {
	Target     postTargetInfo
	Saved      object
	Summary    string
	ArchivedAt string
}

var postResolveHTTPClient = &http.Client{
	CheckRedirect: func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	},
}

func (s *Server) registerReadPost() {
	if !s.groups["read-post"] {
		return
	}
	s.route("read-post", "POST", "/api/v1/posts/read", s.readPost)
}

func postTarget(raw string) (postTargetInfo, bool) {
	u, err := url.Parse(raw)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Port() != "" || u.User != nil {
		return postTargetInfo{}, false
	}
	host := strings.ToLower(u.Hostname())
	if host == "t.cn" && tcnPathPattern.MatchString(u.Path) {
		return postTargetInfo{URL: "https://t.cn" + strings.TrimRight(u.Path, "/")}, true
	}
	if !weiboWebHosts[host] {
		return postTargetInfo{}, false
	}
	var mid string
	if m := desktopPostPattern.FindStringSubmatch(u.Path); m != nil {
		mid = weiboclient.BIDToMID(m[1])
	} else if m := detailPostPattern.FindStringSubmatch(u.Path); m != nil {
		if midDigitPattern.MatchString(m[1]) {
			mid = m[1]
		} else {
			mid = weiboclient.BIDToMID(m[1])
		}
	}
	if mid == "" {
		return postTargetInfo{}, false
	}
	return postTargetInfo{Mid: mid, URL: "https://weibo.com/detail/" + mid}, true
}

func statusMid(o object) string {
	for _, key := range []string{"idstr", "mid", "id"} {
		val, ok := o[key]
		if !ok || val == nil {
			continue
		}
		var s string
		switch x := val.(type) {
		case string:
			s = x
		case float64:
			if x != float64(int64(x)) || x > float64(1<<53-1) || x < 0 {
				continue
			}
			s = strconv.FormatInt(int64(x), 10)
		case json.Number:
			if bi, ok := new(big.Int).SetString(x.String(), 10); ok {
				s = bi.String()
			}
		default:
			continue
		}
		if midDigitPattern.MatchString(s) {
			return s
		}
	}
	return ""
}

func statusTruthy(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case float64:
		return x != 0
	case string:
		return x != "" && x != "0" && strings.ToLower(x) != "false"
	default:
		return false
	}
}

func statusBody(v any, expected string, depth int) object {
	o := obj(v)
	if o == nil {
		return nil
	}
	id := statusMid(o)
	if id == "" || (expected != "" && id != expected) {
		return nil
	}
	var longVal any
	if lt := obj(o["longText"]); lt != nil {
		longVal = lt["longTextContent"]
	} else {
		longVal = first(o, "long_text_content", "long_text")
	}
	full := plain(longVal)
	rawPlain := jsvalue.Trim(txt(o["text_raw"]))
	text := full
	if text == "" {
		text = rawPlain
		if text == "" {
			text = plain(first(o, "text", "content"))
		}
	}
	deleted := statusTruthy(o["deleted"])
	hasLongFlag := statusTruthy(o["isLongText"]) || statusTruthy(o["is_long_text"]) || statusTruthy(o["truncated"])
	complete := text != "" && !deleted && (full != "" || (!hasLongFlag && !unfoldSuffixPattern.MatchString(text)))

	var quotedPost object
	if depth < 3 {
		if q := first(o, "retweeted_status", "retweet"); q != nil {
			quotedPost = statusBody(q, "", depth+1)
			if quotedPost == nil || quotedPost["complete"] != true {
				complete = false
			}
		}
	} else if first(o, "retweeted_status", "retweet") != nil {
		complete = false
	}

	var authorVal any
	if user := obj(o["user"]); user != nil {
		if sn, ok := user["screen_name"].(string); ok {
			authorVal = sn
		}
	}
	var publishedAt any
	if ca, ok := o["created_at"].(string); ok {
		publishedAt = ca
	}

	res := object{
		"id":          id,
		"url":         "https://weibo.com/detail/" + id,
		"author":      authorVal,
		"publishedAt": publishedAt,
		"text":        text,
		"complete":    complete,
	}
	if quotedPost != nil {
		res["quotedPost"] = quotedPost
	}
	return res
}

func unwrapAssetObject(raw object, assetType string) object {
	wrappers := map[string][]string{
		"location":     {"location", "location_info", "poi"},
		"card":         {"card_info", "cardInfo", "page_info", "pageInfo", "template_card"},
		"forward":      {"forward", "forward_info", "retweeted_status", "retweet"},
		"red_envelope": {"red_envelope", "redpacket", "red_packet"},
	}
	if wrap := firstObject(raw, wrappers[assetType]); wrap != nil {
		return wrap
	}
	rec := raw
	if (assetType == "red_envelope" || assetType == "card") && (assetType == "red_envelope" || !isPacket(raw)) {
		if links := linked(raw); len(links) > 0 {
			rec = links[0]
		}
	}
	if slices.Contains([]string{"url", "red_envelope", "card"}, assetType) {
		if status := obj(rec["status"]); status != nil {
			rec = status
		}
	}
	for i := 0; i < 3 && obj(rec["object"]) != nil; i++ {
		rec = obj(rec["object"])
	}
	return rec
}

func resolvePostTarget(ctx context.Context, input string, deadline time.Time, client *http.Client) (postTargetInfo, error) {
	if client == nil {
		client = postResolveHTTPClient
	}
	target, ok := postTarget(input)
	if !ok {
		return postTargetInfo{}, errors.New("UNSUPPORTED_POST_URL")
	}
	visited := map[string]bool{}
	for ok && target.Mid == "" && len(visited) < 5 && !visited[target.URL] {
		remaining := time.Until(deadline)
		if remaining <= 0 {
			return postTargetInfo{}, errors.New("POST_READ_TIMEOUT")
		}
		visited[target.URL] = true
		hopTimeout := remaining
		if hopTimeout > 8*time.Second {
			hopTimeout = 8 * time.Second
		}
		hopCtx, cancel := context.WithTimeout(ctx, hopTimeout)
		req, err := http.NewRequestWithContext(hopCtx, http.MethodGet, target.URL, nil)
		if err != nil {
			cancel()
			break
		}
		resp, err := client.Do(req)
		if resp != nil && resp.Body != nil {
			_, _ = io.Copy(io.Discard, io.LimitReader(resp.Body, 4096))
			_ = resp.Body.Close()
		}
		cancel()
		if err != nil {
			if ctx.Err() != nil || errors.Is(err, context.DeadlineExceeded) {
				if time.Now().After(deadline) {
					return postTargetInfo{}, errors.New("POST_READ_TIMEOUT")
				}
			}
			break
		}
		loc := resp.Header.Get("Location")
		if loc == "" || !slices.Contains([]int{301, 302, 303, 307, 308}, resp.StatusCode) {
			break
		}
		base, _ := url.Parse(target.URL)
		next, err := url.Parse(loc)
		if err != nil {
			break
		}
		if base != nil {
			next = base.ResolveReference(next)
		}
		if next.Scheme+"://"+strings.ToLower(next.Hostname()) == "https://weibo.cn" && next.Path == "/sinaurl" {
			wrapped := next.Query().Get("u")
			if wrapped == "" {
				break
			}
			next, err = url.Parse(wrapped)
			if err != nil {
				break
			}
		}
		target, ok = postTarget(next.String())
	}
	if !ok || target.Mid == "" {
		return postTargetInfo{}, errors.New("UNSUPPORTED_POST_URL")
	}
	return target, nil
}

func (s *Server) archivedPost(
	ctx context.Context,
	owner, accountID, rawURL, groupID, messageID, assetKey, assetType string,
	direct *postTargetInfo,
) (*archivedPostRecord, error) {
	type assetRow struct {
		AssetType  string  `gorm:"column:asset_type"`
		URLVal     *string `gorm:"column:url"`
		RawBytes   []byte  `gorm:"column:raw_json"`
		Title      *string `gorm:"column:title"`
		InsertedAt int64   `gorm:"column:inserted_at"`
	}
	q := s.gdb(ctx).
		Table("message_assets AS s").
		Joins("JOIN messages AS m USING (account_id, group_id, message_id)").
		Joins("JOIN accounts AS a USING (account_id)").
		Where("a.owner_user_id = ? AND s.account_id = ? AND m.is_deleted = 0", owner, accountID).
		Select("s.asset_type, s.url, s.raw_json, s.title, m.inserted_at").
		Order("m.inserted_at DESC")
	if direct != nil {
		urls := []string{direct.URL}
		if rawURL != "" && rawURL != direct.URL {
			urls = append(urls, rawURL)
		}
		if direct.Mid != "" {
			urls = append(urls, "https://m.weibo.cn/detail/"+direct.Mid)
		}
		keys := slices.Clone(urls)
		if direct.Mid != "" {
			keys = append(keys, direct.Mid)
			if bid := weiboclient.PostBID(direct.Mid); bid != "" {
				keys = append(keys, bid)
			}
		}
		q = q.Where("(s.url IS NOT NULL AND s.url <> '' AND s.url IN ?) OR s.asset_key IN ?", urls, keys).Limit(8)
	} else {
		q = q.Where("s.group_id = ? AND s.message_id = ? AND s.asset_key = ?", groupID, messageID, assetKey)
		if assetType != "" {
			q = q.Where("s.asset_type = ?", assetType)
		}
		q = q.Limit(2)
	}
	var rows []assetRow
	if err := q.Scan(&rows).Error; err != nil {
		return nil, err
	}
	if direct == nil && len(rows) > 1 {
		return nil, apiError{400, "AMBIGUOUS_ASSET", "Specify assetType for this asset key"}
	}
	for _, row := range rows {
		var rawObj object
		if len(row.RawBytes) > 0 {
			_ = json.Unmarshal(row.RawBytes, &rawObj)
		}
		meta := metadata(row.AssetType, rawObj)
		var unwrapped object
		if rawObj != nil {
			unwrapped = unwrapAssetObject(rawObj, row.AssetType)
		}
		var body object
		if meta != nil && txt(meta["kind"]) == "post" {
			body = statusBody(unwrapped, "", 0)
		}
		candidates := []string{}
		if body != nil {
			candidates = append(candidates, txt(body["url"]))
		}
		if meta != nil {
			candidates = append(candidates, txt(meta["targetUrl"]))
		}
		if row.URLVal != nil && *row.URLVal != "" {
			candidates = append(candidates, *row.URLVal)
		}
		if meta != nil {
			if aliases, ok := meta["urlAliases"].([]string); ok {
				candidates = append(candidates, aliases...)
			}
		}
		var target postTargetInfo
		foundTarget := false
		for _, c := range candidates {
			if c == "" {
				continue
			}
			if parsed, ok := postTarget(c); ok {
				target = parsed
				foundTarget = true
				break
			}
		}
		if !foundTarget {
			continue
		}
		if direct != nil && direct.Mid != "" && target.Mid != direct.Mid {
			continue
		}
		archivedAt := time.Unix(row.InsertedAt, 0).UTC().Format("2006-01-02T15:04:05.000Z")
		var summary string
		if meta != nil {
			summary = txt(meta["text"])
			if summary == "" {
				summary = txt(meta["description"])
			}
		}
		if summary == "" && row.Title != nil {
			summary = *row.Title
		}
		var saved object
		if body != nil {
			complete, _ := body["complete"].(bool)
			saved = object{
				"post":       body,
				"complete":   complete,
				"source":     "archive",
				"archivedAt": archivedAt,
				"readAt":     time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
			}
		}
		return &archivedPostRecord{
			Target:     target,
			Saved:      saved,
			Summary:    summary,
			ArchivedAt: archivedAt,
		}, nil
	}
	return nil, nil
}

func (s *Server) enqueuePostRead(ctx context.Context, accountID, owner, canonicalURL string) (string, error) {
	var jobID string
	err := s.txGorm(ctx, func(tx *gorm.DB) error {
		if err := advisoryXactLock(tx, "read-post:"+accountID); err != nil {
			return err
		}
		now := time.Now().Unix()
		if err := tx.Where("expires_at <= ?", now).Delete(&models.PostRead{}).Error; err != nil {
			return err
		}
		err := tx.Model(&models.PostRead{}).
			Where("account_id = ? AND owner_user_id = ? AND url = ? AND status IN ('pending', 'running')", accountID, owner, canonicalURL).
			Select("id").
			Limit(1).
			Take(&jobID).Error
		if err == nil {
			return nil
		}
		if !isNotFound(err) {
			return err
		}
		var ownedCount int64
		if err := tx.Model(&models.Account{}).Where("account_id = ? AND owner_user_id = ?", accountID, owner).Count(&ownedCount).Error; err != nil {
			return err
		}
		jobID = uuid.NewString()
		if ownedCount == 0 {
			return nil
		}
		return tx.Create(&models.PostRead{
			ID:          jobID,
			AccountID:   accountID,
			OwnerUserID: owner,
			URL:         canonicalURL,
			Status:      "pending",
			ExpiresAt:   now + 45,
		}).Error
	})
	return jobID, err
}

func (s *Server) getPostReadResult(ctx context.Context, id, owner string) (status string, resultObj object, errMsg string, found bool, err error) {
	var row struct {
		Status string  `gorm:"column:status"`
		Result []byte  `gorm:"column:result"`
		Error  *string `gorm:"column:error"`
	}
	err = s.gdb(ctx).
		Table("post_reads AS p").
		Joins("JOIN accounts AS a USING (account_id, owner_user_id)").
		Where("p.id = ? AND p.owner_user_id = ? AND p.expires_at > ?", id, owner, time.Now().Unix()).
		Select("p.status, p.result, p.error").
		Take(&row).Error
	if isNotFound(err) {
		return "", nil, "", false, nil
	}
	if err != nil {
		return "", nil, "", false, err
	}
	if len(row.Result) > 0 {
		_ = json.Unmarshal(row.Result, &resultObj)
	}
	if row.Error != nil {
		errMsg = *row.Error
	}
	return row.Status, resultObj, errMsg, true, nil
}

func (s *Server) readPost(r *request) (any, error) {
	accountID := txt(r.body["accountId"])
	rawURL := txt(r.body["url"])
	groupID := txt(r.body["groupId"])
	messageID := txt(r.body["messageId"])
	assetKey := txt(r.body["assetKey"])
	assetType := txt(r.body["assetType"])
	refresh, _ := r.body["refresh"].(bool)

	var directPtr *postTargetInfo
	if rawURL != "" {
		parsed, ok := postTarget(rawURL)
		if !ok || groupID != "" || messageID != "" || assetKey != "" || assetType != "" {
			return nil, apiError{400, "INVALID_POST_SELECTOR", "Supply one Weibo status URL or an archived group/message/asset key."}
		}
		directPtr = &parsed
	} else if groupID == "" || messageID == "" || assetKey == "" {
		return nil, apiError{400, "INVALID_POST_SELECTOR", "Supply one Weibo status URL or an archived group/message/asset key."}
	}

	var acct models.Account
	err := s.gdb(r.Context()).
		Select("enabled, archived_at").
		Where("account_id = ? AND owner_user_id = ?", accountID, r.owner).
		Take(&acct).Error
	if isNotFound(err) {
		return nil, apiError{404, "ACCOUNT_NOT_FOUND", "Account unavailable"}
	}
	if err != nil {
		return nil, err
	}
	enabled := acct.Enabled
	isArchived := acct.ArchivedAt != nil

	archived, err := s.archivedPost(r.Context(), r.owner, accountID, rawURL, groupID, messageID, assetKey, assetType, directPtr)
	if err != nil {
		return nil, err
	}
	if !refresh && archived != nil && archived.Saved != nil && archived.Saved["complete"] == true {
		return archived.Saved, nil
	}

	var target postTargetInfo
	if archived != nil {
		target = archived.Target
	} else if directPtr != nil {
		target = *directPtr
	} else {
		return nil, apiError{404, "POST_NOT_FOUND", "Owned post attachment unavailable"}
	}

	incomplete := func(code string) (any, error) {
		if archived != nil && (archived.Saved != nil || archived.Summary != "") {
			var postVal any
			if archived.Saved != nil {
				postVal = archived.Saved["post"]
			}
			out := object{
				"source":     "archive",
				"post":       postVal,
				"archivedAt": archived.ArchivedAt,
				"readAt":     time.Now().UTC().Format("2006-01-02T15:04:05.000Z"),
				"url":        target.URL,
				"complete":   false,
				"reason":     code,
			}
			if archived.Summary != "" {
				out["summary"] = archived.Summary
			}
			return out, nil
		}
		status := 502
		switch code {
		case "POST_READ_TIMEOUT":
			status = 504
		case "COLLECTOR_UNAVAILABLE":
			status = 503
		case "UNSUPPORTED_POST_URL":
			status = 400
		}
		return nil, apiError{status, code, "The requested live post could not be read"}
	}

	if enabled == 0 || isArchived {
		return incomplete("COLLECTOR_UNAVAILABLE")
	}

	canonical := target
	if canonical.Mid == "" {
		resolved, rErr := resolvePostTarget(r.Context(), canonical.URL, time.Now().Add(6*time.Second), postResolveHTTPClient)
		if rErr != nil {
			if rErr.Error() == "UNSUPPORTED_POST_URL" {
				return incomplete("UNSUPPORTED_POST_URL")
			}
			return incomplete("POST_UNAVAILABLE")
		}
		canonical = resolved
		matched, mErr := s.archivedPost(r.Context(), r.owner, accountID, canonical.URL, "", "", "", "", &canonical)
		if mErr != nil {
			return nil, mErr
		}
		if !refresh && matched != nil && matched.Saved != nil && matched.Saved["complete"] == true {
			return matched.Saved, nil
		}
		if matched != nil {
			archived = matched
		}
	}

	jobID, err := s.enqueuePostRead(r.Context(), accountID, r.owner, canonical.URL)
	if err != nil {
		return nil, err
	}
	deadline := time.Now().Add(45 * time.Second)
	for time.Now().Before(deadline) {
		if r.Context().Err() != nil {
			break
		}
		status, resultObj, errMsg, found, qErr := s.getPostReadResult(r.Context(), jobID, r.owner)
		if qErr != nil {
			return nil, qErr
		}
		if !found {
			break
		}
		if status == "done" {
			if resultObj != nil {
				return resultObj, nil
			}
			code := errMsg
			if code == "" {
				code = "POST_UNAVAILABLE"
			}
			return incomplete(code)
		}
		timer := time.NewTimer(350 * time.Millisecond)
		select {
		case <-r.Context().Done():
			timer.Stop()
			return nil, r.Context().Err()
		case <-timer.C:
		}
	}
	return incomplete("POST_READ_TIMEOUT")
}
