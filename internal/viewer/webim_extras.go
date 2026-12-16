package viewer

import (
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"maps"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"time"

	"github.com/lib/pq"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
	"weibogroup/internal/msgtype"
)

var (
	tcnShortURLPattern       = regexp.MustCompile(`^https?://t\.cn/[A-Za-z0-9]{1,32}/?$`)
	csvUIDsPattern           = regexp.MustCompile(`^[0-9]+(?:,[0-9]+){0,49}$`)
	pinTargetIDNumericRegexp = regexp.MustCompile(`^[0-9]{1,64}$`)
)

type emojiManifestState struct {
	Emojis    map[string]string `json:"emojis"`
	UpdatedAt *int64            `json:"updatedAt"`
}

func (s *Server) registerWebIMExtras() {
	for _, prefix := range []string{"/api/ui", "/api/v1"} {
		s.route("messages", "GET", prefix+"/accounts/{accountId}/friends/bilateral", s.listBilateralFriends)
		s.route("messages", "GET", prefix+"/accounts/{accountId}/weibo-users/lookup", s.lookupWeiboUser)
		s.route("chat-write", "POST", prefix+"/accounts/{accountId}/conversations/pin", s.setConversationPin)
		s.route("messages", "GET", prefix+"/accounts/{accountId}/groups/{groupId}/notification-setting", s.getGroupNotificationSetting)
		s.route("chat-write", "POST", prefix+"/accounts/{accountId}/groups/{groupId}/notification-setting", s.setGroupNotificationSetting)
		s.route("messages", "GET", prefix+"/accounts/{accountId}/direct-messages/block-status", s.checkDirectMessageBlock)
		s.route("chat-write", "POST", prefix+"/accounts/{accountId}/direct-messages/block", s.setDirectMessageBlock)
		s.route("chat-write", "POST", prefix+"/accounts/{accountId}/direct-messages/public/block-all", s.setPublicDirectMessageBlock)
		s.route("chat-write", "POST", prefix+"/accounts/{accountId}/direct-messages/{messageId}/destroy", s.deleteDirectMessage)
		s.route("chat-write", "POST", prefix+"/accounts/{accountId}/direct-messages/public/destroy-all", s.destroyAllPublicDirectMessages)
		s.route("messages", "POST", prefix+"/accounts/{accountId}/groups/{groupId}/messages/fetch-live", s.fetchGroupMessagesLive)
		s.route("messages", "POST", prefix+"/accounts/{accountId}/direct-messages/fetch-live", s.fetchDirectMessagesLive)
		s.route("messages", "GET", prefix+"/accounts/{accountId}/short-url/info", s.resolveShortUrl)
		s.route("messages", "POST", prefix+"/accounts/{accountId}/emojis/sync", s.syncWeiboEmojis)
	}
}

func (s *Server) webIMAccountSession(ctx context.Context, owner, accountID, targetPath string) (dmSessionRow, error) {
	var sess dmSessionRow
	var err error
	if s.webIMSessionOverride != nil {
		sess, err = s.webIMSessionOverride(ctx, owner, accountID)
	} else {
		sess, err = s.dmAccountSession(ctx, owner, accountID)
	}
	if err != nil {
		return dmSessionRow{}, err
	}
	if sess.Archived {
		return dmSessionRow{}, apiError{400, "ACCOUNT_ARCHIVED", "Account is archived"}
	}
	u, err := url.Parse(dmAPIBase + targetPath)
	if err != nil || mediaCookies(sess.Cookies, u) == "" {
		return dmSessionRow{}, apiError{400, "DM_COOKIES_REQUIRED", "Saved Weibo login cookies are required"}
	}
	return sess, nil
}

func doWebIMUpstream(ctx context.Context, method, target, cookies string, form url.Values) (any, error) {
	return doWebIMUpstreamCore(ctx, method, target, cookies, form, false)
}

func doWebIMUpstreamCore(ctx context.Context, method, target, cookies string, form url.Values, isDMRead bool) (any, error) {
	u, err := url.Parse(target)
	if err != nil {
		return nil, err
	}
	cookie := mediaCookies(cookies, u)
	if cookie == "" {
		return nil, apiError{400, "DM_COOKIES_REQUIRED", "Saved Weibo login cookies are required"}
	}
	reqCtx, cancel := context.WithTimeout(ctx, viewerRequestTimeout("WEIBO_REQUEST_TIMEOUT_MS", 15*time.Second))
	defer cancel()

	var body io.Reader
	if method == http.MethodPost {
		body = strings.NewReader(strings.ReplaceAll(form.Encode(), "+", "%20"))
	}
	req, err := http.NewRequestWithContext(reqCtx, method, target, body)
	if err != nil {
		return nil, err
	}
	for k, v := range map[string]string{
		"Cookie":          cookie,
		"Referer":         "https://api.weibo.com/chat",
		"Origin":          "https://api.weibo.com",
		"User-Agent":      mediaUserAgent(),
		"Accept":          "application/json, text/plain, */*",
		"Accept-Language": "zh-CN,zh;q=0.9",
	} {
		req.Header.Set(k, v)
	}
	if method == http.MethodPost {
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	}

	resp, err := dmHTTPClient.Do(req)
	if err != nil {
		return nil, apiError{502, "DM_UPSTREAM_UNAVAILABLE", "Could not reach Weibo WebIM service"}
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024+1))
	if err != nil || len(data) > 4*1024*1024 {
		return nil, apiError{502, "DM_UPSTREAM_INVALID", "Invalid response from Weibo WebIM service"}
	}

	var decoded any
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.UseNumber()
	decodeErr := dec.Decode(&decoded)
	obj, _ := decoded.(map[string]any)
	if resp.StatusCode == 401 {
		return nil, apiError{400, "WEIBO_SESSION_EXPIRED", "Weibo account session expired; please re-login in Admin"}
	}
	if obj != nil && (obj["error"] != nil || obj["error_code"] != nil) {
		code := dmAnyInt(obj["error_code"])
		msg := dmAnyString(obj["error"])
		if isWeiboAuthError(code, msg) {
			return nil, apiError{400, "WEIBO_SESSION_EXPIRED", "Weibo account session expired; please re-login in Admin"}
		}
		if isDMRead {
			return nil, apiError{502, "DM_UPSTREAM_REJECTED", "Weibo rejected the direct message read request"}
		}
		if code == 20003 {
			return nil, apiError{404, "USER_NOT_FOUND", sanitizeUpstreamMessage(msg)}
		}
		return nil, apiError{422, "WEIBO_UPSTREAM_REJECTED", sanitizeUpstreamMessage(msg)}
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || decodeErr != nil {
		return nil, apiError{502, "DM_UPSTREAM_FAILED", "Weibo WebIM service returned an error"}
	}
	return decoded, nil
}

func isExplicitFalse(v any) bool {
	switch t := v.(type) {
	case bool:
		return !t
	case int:
		return t == 0
	case int64:
		return t == 0
	case json.Number:
		return t.String() == "0"
	case float64:
		return t == 0
	case string:
		s := strings.TrimSpace(strings.ToLower(t))
		return s == "0" || s == "false"
	default:
		return false
	}
}

func fetchWebIMUpstreamMap(ctx context.Context, target, cookies string) (map[string]any, error) {
	val, err := doWebIMUpstream(ctx, http.MethodGet, target, cookies, nil)
	if err != nil {
		return nil, err
	}
	obj, ok := val.(map[string]any)
	if !ok || obj == nil {
		return nil, apiError{502, "DM_UPSTREAM_INVALID", "Unexpected response format from Weibo WebIM service"}
	}
	return obj, nil
}

func postWebIMUpstreamForm(ctx context.Context, target, cookies string, fields url.Values) (map[string]any, error) {
	if fields == nil {
		fields = url.Values{}
	}
	if !fields.Has("source") {
		fields.Set("source", "209678993")
	}
	val, err := doWebIMUpstream(ctx, http.MethodPost, target, cookies, fields)
	if err != nil {
		return nil, err
	}
	obj, _ := val.(map[string]any)
	if obj == nil {
		obj = map[string]any{}
	}
	if rawResult, exists := obj["result"]; exists && isExplicitFalse(rawResult) {
		return nil, apiError{422, "WEIBO_UPSTREAM_REJECTED", "Weibo rejected the request"}
	}
	return obj, nil
}

func parseWeiboUserMap(m map[string]any) object {
	uid, screenName, avatarURL := extractWeiboUserFields(m, "")
	if screenName == "" {
		screenName = uid
	}
	return object{
		"uid":         uid,
		"screenName":  screenName,
		"avatarUrl":   avatarURL,
		"verified":    dmAnyBool(m["verified"]),
		"description": dmAnyString(m["description"]),
	}
}

func (s *Server) listBilateralFriends(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, "/webim/query_bilateral_friends.json")
	if err != nil {
		return nil, err
	}
	target := fmt.Sprintf("%s/webim/query_bilateral_friends.json?source=209678993&t=%d", dmAPIBase, time.Now().UnixMilli())
	val, err := doWebIMUpstream(r.Context(), http.MethodGet, target, sess.Cookies, nil)
	if err != nil {
		return nil, err
	}
	var rawFriends []any
	switch typed := val.(type) {
	case map[string]any:
		rawFriends, _ = typed["friends"].([]any)
		if rawFriends == nil {
			rawFriends, _ = typed["users"].([]any)
		}
		if rawFriends == nil {
			rawFriends, _ = typed["data"].([]any)
		}
	case []any:
		rawFriends = typed
	}
	q := strings.ToLower(strings.TrimSpace(r.q.Get("q")))
	friends := make([]object, 0, len(rawFriends))
	seen := make(map[string]bool, len(rawFriends))
	for _, entry := range rawFriends {
		m, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		user := parseWeiboUserMap(m)
		uid := txt(user["uid"])
		if !dmUIDPattern.MatchString(uid) || seen[uid] {
			continue
		}
		seen[uid] = true
		if q != "" {
			nameLower := strings.ToLower(txt(user["screenName"]))
			if !strings.Contains(nameLower, q) && !strings.Contains(uid, q) {
				continue
			}
		}
		friends = append(friends, user)
	}
	return object{"friends": friends}, nil
}

func (s *Server) lookupWeiboUser(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	uid := strings.TrimSpace(r.q.Get("uid"))
	screenName := strings.TrimSpace(r.q.Get("screenName"))
	if uid == "" && screenName == "" {
		return nil, invalid("Either uid or screenName must be provided")
	}
	if uid != "" && !dmNumericUIDPattern.MatchString(uid) {
		return nil, invalid("uid must be a numeric Weibo user ID")
	}
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, "/webim/2/users/show.json")
	if err != nil {
		return nil, err
	}
	v := url.Values{
		"source": {"209678993"},
		"t":      {strconv.FormatInt(time.Now().UnixMilli(), 10)},
	}
	if uid != "" {
		v.Set("uid", uid)
	} else {
		v.Set("screen_name", screenName)
	}
	target := dmAPIBase + "/webim/2/users/show.json?" + v.Encode()
	payload, err := fetchWebIMUpstreamMap(r.Context(), target, sess.Cookies)
	if err != nil {
		return nil, err
	}
	user := parseWeiboUserMap(payload)
	if !dmUIDPattern.MatchString(txt(user["uid"])) {
		return nil, apiError{404, "USER_NOT_FOUND", "Weibo user not found"}
	}
	return object{"user": user}, nil
}

func (s *Server) setConversationPin(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	targetType := txt(r.body["targetType"])
	targetID := strings.TrimSpace(txt(r.body["targetId"]))
	pinned, _ := r.body["pinned"].(bool)
	if targetType != "dm" && targetType != "group" {
		return nil, invalid("targetType must be dm or group")
	}
	if !pinTargetIDNumericRegexp.MatchString(targetID) {
		return nil, invalid("targetId must be numeric")
	}

	path := "/webim/2/direct_messages/delete_top_contact.json"
	if pinned {
		path = "/webim/2/direct_messages/add_top_contact.json"
	}
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, path)
	if err != nil {
		return nil, err
	}
	fields := url.Values{"source": {"209678993"}}
	if targetType == "group" {
		fields.Set("chat_ids", targetID)
	} else {
		fields.Set("uids", targetID)
	}
	if _, err := postWebIMUpstreamForm(r.Context(), dmAPIBase+path, sess.Cookies, fields); err != nil {
		return nil, err
	}
	return object{
		"ok":         true,
		"targetType": targetType,
		"targetId":   targetID,
		"pinned":     pinned,
	}, nil
}

func (s *Server) getGroupNotificationSetting(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	groupID := r.PathValue("groupId")
	path := "/webim/2/notice_center/discussion_group/push_settings.json"
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, path)
	if err != nil {
		return nil, err
	}
	v := url.Values{
		"call_from": {"mobile"},
		"dgid":      {groupID},
		"source":    {"209678993"},
		"t":         {strconv.FormatInt(time.Now().UnixMilli(), 10)},
	}
	payload, err := fetchWebIMUpstreamMap(r.Context(), dmAPIBase+path+"?"+v.Encode(), sess.Cookies)
	if err != nil {
		return nil, err
	}
	switchVal := payload["switch"]
	if switchVal == nil {
		if dataMap, ok := payload["data"].(map[string]any); ok {
			switchVal = dataMap["switch"]
		}
	}
	muted := !dmAnyBool(switchVal)
	return object{"ok": true, "groupId": groupID, "muted": muted}, nil
}

func (s *Server) setGroupNotificationSetting(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	groupID := r.PathValue("groupId")
	muted, _ := r.body["muted"].(bool)
	path := "/webim/groupchat/update_user_settings.json"
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, path)
	if err != nil {
		return nil, err
	}
	settingVal := "1"
	if muted {
		settingVal = "0"
	}
	fields := url.Values{
		"id":                       {groupID},
		"user_custom_msg_setting": {settingVal},
		"source":                   {"209678993"},
	}
	if _, err := postWebIMUpstreamForm(r.Context(), dmAPIBase+path, sess.Cookies, fields); err != nil {
		return nil, err
	}
	return object{"ok": true, "groupId": groupID, "muted": muted}, nil
}

func (s *Server) checkDirectMessageBlock(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	uidsParam := strings.TrimSpace(r.q.Get("uids"))
	includePublic := r.q.Get("includePublic") == "1"
	if uidsParam != "" && !csvUIDsPattern.MatchString(uidsParam) {
		return nil, invalid("uids must be a comma-separated list of 1 to 50 numeric UIDs")
	}
	checkPath := "/webim/2/direct_messages/block/check_batch.json"
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, checkPath)
	if err != nil {
		return nil, err
	}
	users := object{}
	if uidsParam != "" {
		v := url.Values{
			"uids":   {uidsParam},
			"source": {"209678993"},
			"t":      {strconv.FormatInt(time.Now().UnixMilli(), 10)},
		}
		payload, err := fetchWebIMUpstreamMap(r.Context(), dmAPIBase+checkPath+"?"+v.Encode(), sess.Cookies)
		if err != nil {
			return nil, err
		}
		sourceMap := payload
		if dataMap, ok := payload["data"].(map[string]any); ok {
			sourceMap = dataMap
		}
		for _, uid := range strings.Split(uidsParam, ",") {
			rawEntry, ok := payload[uid].(map[string]any)
			if !ok {
				rawEntry, ok = sourceMap[uid].(map[string]any)
			}
			if ok {
				users[uid] = object{
					"blocked":            dmAnyBool(rawEntry["blocked"]),
					"blockedInteractive": dmAnyBool(rawEntry["blocked_interactive"]),
				}
			}
		}
	}
	var publicBlocked any = nil
	if includePublic {
		pubPath := "/webim/2/direct_messages/public/block_query.json"
		v := url.Values{
			"source": {"209678993"},
			"t":      {strconv.FormatInt(time.Now().UnixMilli(), 10)},
		}
		pubPayload, err := fetchWebIMUpstreamMap(r.Context(), dmAPIBase+pubPath+"?"+v.Encode(), sess.Cookies)
		if err != nil {
			return nil, err
		}
		publicBlocked = dmAnyBool(pubPayload["result"])
	}
	return object{"users": users, "publicBlocked": publicBlocked}, nil
}

func (s *Server) setDirectMessageBlock(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	rawUIDs, _ := r.body["uids"].([]any)
	blocked, _ := r.body["blocked"].(bool)
	uids := make([]string, 0, len(rawUIDs))
	seen := make(map[string]bool, len(rawUIDs))
	for _, entry := range rawUIDs {
		uid := strings.TrimSpace(txt(entry))
		if !dmNumericUIDPattern.MatchString(uid) {
			return nil, invalid("uids must contain only valid numeric UIDs")
		}
		if seen[uid] {
			continue
		}
		seen[uid] = true
		uids = append(uids, uid)
	}
	if len(uids) == 0 || len(uids) > 50 {
		return nil, invalid("Between 1 and 50 valid numeric uids are required")
	}
	path := "/webim/2/direct_messages/unblock_batch.json"
	if blocked {
		path = "/webim/2/direct_messages/block_batch.json"
	}
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, path)
	if err != nil {
		return nil, err
	}
	fields := url.Values{
		"uids":   {strings.Join(uids, ",")},
		"source": {"209678993"},
	}
	if _, err := postWebIMUpstreamForm(r.Context(), dmAPIBase+path, sess.Cookies, fields); err != nil {
		return nil, err
	}
	return object{"ok": true, "blocked": blocked, "uids": uids}, nil
}

func (s *Server) setPublicDirectMessageBlock(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	blocked, _ := r.body["blocked"].(bool)
	path := "/webim/2/direct_messages/public/unblock_all.json"
	if blocked {
		path = "/webim/2/direct_messages/public/block_all.json"
	}
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, path)
	if err != nil {
		return nil, err
	}
	if _, err := postWebIMUpstreamForm(r.Context(), dmAPIBase+path, sess.Cookies, url.Values{"source": {"209678993"}}); err != nil {
		return nil, err
	}
	return object{"ok": true, "blocked": blocked}, nil
}

func (s *Server) deleteDirectMessage(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	mid := r.PathValue("messageId")
	path := "/webim/2/direct_messages/destroy.json"
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, path)
	if err != nil {
		return nil, err
	}
	fields := url.Values{"id": {mid}, "source": {"209678993"}}
	if _, err := postWebIMUpstreamForm(r.Context(), dmAPIBase+path, sess.Cookies, fields); err != nil {
		return nil, err
	}
	if s.orm != nil {
		now := time.Now().Unix()
		_ = s.txGorm(r.Context(), func(tx *gorm.DB) error {
			var existing models.DirectMessage
			err := tx.Select("peer_uid").
				Where("account_id = ? AND message_id = ?", accountID, mid).
				Take(&existing).Error
			if err != nil && !errors.Is(err, gorm.ErrRecordNotFound) {
				return err
			}
			if err := tx.Where("account_id = ? AND message_id = ?", accountID, mid).Delete(&models.DirectMessage{}).Error; err != nil {
				return err
			}
			if existing.PeerUID == "" {
				return nil
			}
			var total int64
			if err := tx.Model(&models.DirectMessage{}).
				Where("account_id = ? AND peer_uid = ?", accountID, existing.PeerUID).
				Count(&total).Error; err != nil {
				return err
			}
			updates := map[string]any{
				"message_count": int(total),
				"updated_at":    now,
			}
			var newest models.DirectMessage
			if err := tx.Model(&models.DirectMessage{}).
				Where("account_id = ? AND peer_uid = ?", accountID, existing.PeerUID).
				Order(models.MessageIDOrderFor("message_id") + " DESC").
				Take(&newest).Error; err == nil {
				updates["last_message_id"] = newest.MessageID
				updates["last_message_text"] = newest.Content
				updates["last_message_time"] = newest.MessageTime
			} else if isNotFound(err) {
				updates["last_message_id"] = nil
				updates["last_message_text"] = ""
			} else {
				return err
			}
			return tx.Model(&models.DirectMessageThread{}).
				Where("account_id = ? AND peer_uid = ?", accountID, existing.PeerUID).
				Updates(updates).Error
		})
	}
	return object{"ok": true, "mid": mid}, nil
}

func (s *Server) destroyAllPublicDirectMessages(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	path := "/webim/2/direct_messages/public/destroy_all.json"
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, path)
	if err != nil {
		return nil, err
	}
	if _, err := postWebIMUpstreamForm(r.Context(), dmAPIBase+path, sess.Cookies, url.Values{"source": {"209678993"}}); err != nil {
		return nil, err
	}
	if s.orm != nil {
		_ = s.txGorm(r.Context(), func(tx *gorm.DB) error {
			sub := tx.Model(&models.DirectMessageThread{}).
				Select("peer_uid").
				Where("account_id = ? AND is_unfollowed = 1", accountID)
			if err := tx.Where("account_id = ? AND peer_uid IN (?)", accountID, sub).Delete(&models.DirectMessage{}).Error; err != nil {
				return err
			}
			return tx.Where("account_id = ? AND is_unfollowed = 1", accountID).Delete(&models.DirectMessageThread{}).Error
		})
	}
	return object{"ok": true}, nil
}

func extractLiveMessageIDs(body object) ([]string, error) {
	rawList, _ := body["messageIds"].([]any)
	out := make([]string, 0, len(rawList))
	seen := make(map[string]bool, len(rawList))
	for _, entry := range rawList {
		id := strings.TrimSpace(txt(entry))
		if !dmNumericUIDPattern.MatchString(id) {
			return nil, invalid("messageIds must contain only numeric message IDs")
		}
		if seen[id] {
			continue
		}
		seen[id] = true
		out = append(out, id)
	}
	if len(out) == 0 || len(out) > 50 {
		return nil, invalid("Between 1 and 50 messageIds are required")
	}
	return out, nil
}

func normalizeLiveGroupMessage(m map[string]any) object {
	mid := dmFirstStr(m, "idstr", "id", "mid")
	fromUser, _ := m["from_user"].(map[string]any)
	_, senderName, senderAvatar := extractWeiboUserFields(fromUser, "")
	senderUID := dmAnyString(m["from_uid"])
	if senderUID == "" {
		senderUID = dmFirstStr(fromUser, "idstr", "id")
	}
	return object{
		"messageId":       mid,
		"senderUid":       senderUID,
		"senderName":      senderName,
		"senderAvatarUrl": senderAvatar,
		"content":         dmFirstStr(m, "content", "text"),
		"messageTime":     parseDMTimestamp(m["time"], m["created_at"]),
		"mediaType":       dmAnyInt(m["media_type"]),
		"raw":             m,
	}
}

func (s *Server) fetchGroupMessagesLive(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	groupID := r.PathValue("groupId")
	ids, err := extractLiveMessageIDs(r.body)
	if err != nil {
		return nil, err
	}

	var targetPath string
	v := url.Values{
		"id":            {groupID},
		"convert_emoji": {"1"},
		"query_sender":  {"1"},
		"source":        {"209678993"},
		"t":             {strconv.FormatInt(time.Now().UnixMilli(), 10)},
	}
	if len(ids) == 1 {
		targetPath = "/webim/groupchat/query_message.json"
		v.Set("mid", ids[0])
	} else {
		targetPath = "/webim/groupchat/batch_query_messages.json"
		v.Set("mids", strings.Join(ids, ","))
	}
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, targetPath)
	if err != nil {
		return nil, err
	}
	val, err := doWebIMUpstream(r.Context(), http.MethodGet, dmAPIBase+targetPath+"?"+v.Encode(), sess.Cookies, nil)
	if err != nil {
		return nil, err
	}

	var rawMsgs []map[string]any
	switch typed := val.(type) {
	case map[string]any:
		if single, ok := typed["message"].(map[string]any); ok {
			rawMsgs = append(rawMsgs, single)
		}
		if list, ok := typed["messages"].([]any); ok {
			for _, item := range list {
				if m, ok := item.(map[string]any); ok {
					rawMsgs = append(rawMsgs, m)
				}
			}
		}
		if len(rawMsgs) == 0 {
			if list, ok := typed["data"].([]any); ok {
				for _, item := range list {
					if m, ok := item.(map[string]any); ok {
						rawMsgs = append(rawMsgs, m)
					}
				}
			} else if single, ok := typed["data"].(map[string]any); ok && (single["idstr"] != nil || single["id"] != nil || single["mid"] != nil) {
				rawMsgs = append(rawMsgs, single)
			} else if typed["idstr"] != nil || typed["id"] != nil || typed["mid"] != nil {
				rawMsgs = append(rawMsgs, typed)
			}
		}
	case []any:
		for _, item := range typed {
			if m, ok := item.(map[string]any); ok {
				rawMsgs = append(rawMsgs, m)
			}
		}
	}

	now := time.Now().Unix()
	out := make([]object, 0, len(rawMsgs))
	byMID := make(map[string]models.Message, len(rawMsgs))
	for _, m := range rawMsgs {
		norm := normalizeLiveGroupMessage(m)
		mid := txt(norm["messageId"])
		if mid == "" {
			continue
		}
		out = append(out, norm)
		if s.orm != nil {
			rawBytes, _ := json.Marshal(m)
			contentStr := txt(norm["content"])
			senderUID := txt(norm["senderUid"])
			senderName := txt(norm["senderName"])
			msgTime, _ := norm["messageTime"].(int64)
			mediaType, _ := norm["mediaType"].(int)
			intPtr := func(key string) *int {
				if v, ok := m[key]; ok && v != nil {
					n := dmAnyInt(v)
					return &n
				}
				return nil
			}
			msgTypePtr := intPtr("type")
			subTypePtr := intPtr("sub_type")
			isRec := 0
			if (msgTypePtr != nil && *msgTypePtr == 344) || dmAnyInt(m["recall_status"]) == 1 {
				isRec = 1
			}
			isSys, msgKind := msgtype.ClassifySystemNotice(senderUID, senderName, msgTypePtr, subTypePtr, contentStr, m)
			isSysInt := 0
			if isSys {
				isSysInt = 1
			}
			types := msgtype.Classify(&mediaType, msgTypePtr, subTypePtr, isSysInt, isRec, msgKind, contentStr, m, false)
			row := models.Message{
				AccountID:    accountID,
				GroupID:      groupID,
				MessageID:    mid,
				MessageType:  msgTypePtr,
				SubType:      subTypePtr,
				IsSystem:     isSysInt,
				IsRecalled:   isRec,
				MessageKind:  msgKind,
				MessageTypes: pq.StringArray(types),
				RawJSON:      rawBytes,
				Source:       "webim-live-fetch",
				InsertedAt:   now,
				UpdatedAt:    now,
			}
			if msgTime > 0 {
				row.MessageTime = &msgTime
			}
			if senderUID != "" {
				row.SenderUID = &senderUID
			}
			if senderName != "" {
				row.SenderName = &senderName
			}
			if contentStr != "" {
				row.Content = &contentStr
			}
			row.MediaType = &mediaType
			byMID[mid] = row
		}
	}
	if s.orm != nil && len(byMID) > 0 {
		rows := make([]models.Message, 0, len(byMID))
		for _, row := range byMID {
			rows = append(rows, row)
		}
		slices.SortFunc(rows, func(a, b models.Message) int {
			return cmp.Compare(models.MessageIDOrderKey(a.MessageID), models.MessageIDOrderKey(b.MessageID))
		})
		doUpdates := map[string]any{
			"raw_json":     gorm.Expr("excluded.raw_json"),
			"content":      gorm.Expr("COALESCE(NULLIF(excluded.content, ''), messages.content)"),
			"sender_uid":   gorm.Expr("COALESCE(NULLIF(excluded.sender_uid, ''), messages.sender_uid)"),
			"sender_name":  gorm.Expr("COALESCE(NULLIF(excluded.sender_name, ''), messages.sender_name)"),
			"message_time": gorm.Expr("COALESCE(messages.message_time, excluded.message_time)"),
			"message_type": gorm.Expr("COALESCE(excluded.message_type, messages.message_type)"),
			"sub_type":     gorm.Expr("COALESCE(excluded.sub_type, messages.sub_type)"),
			"media_type":   gorm.Expr("excluded.media_type"),
			"is_recalled":  gorm.Expr("GREATEST(messages.is_recalled, excluded.is_recalled)"),
			"is_system":    gorm.Expr("GREATEST(messages.is_system, excluded.is_system)"),
			"message_kind": gorm.Expr("CASE WHEN GREATEST(messages.is_system, excluded.is_system) = 1 THEN 'system_notice' ELSE COALESCE(NULLIF(excluded.message_kind, ''), messages.message_kind) END"),
			"message_types": gorm.Expr(`(
				SELECT CASE
					WHEN cardinality(merged) > 1 AND 'text' = ANY(merged) THEN array_remove(merged, 'text')
					ELSE merged
				END
				FROM (
					SELECT ARRAY(
						SELECT DISTINCT t
						FROM unnest(
							excluded.message_types ||
							ARRAY(SELECT x FROM unnest(messages.message_types) AS x WHERE x IN ('recall', 'audio'))
						) AS t
					) AS merged
				) AS s
			)`),
			"updated_at": gorm.Expr("excluded.updated_at"),
		}
		if err := s.gdb(r.Context()).Clauses(clause.OnConflict{
			Columns:   []clause.Column{{Name: "account_id"}, {Name: "group_id"}, {Name: "message_id"}},
			DoUpdates: clause.Assignments(doUpdates),
		}).CreateInBatches(&rows, 100).Error; err != nil {
			slog.Warn("fetchGroupMessagesLive persist failed", "accountId", accountID, "groupId", groupID, "count", len(rows), "error", err)
		}
	}
	return object{"messages": out}, nil
}

func (s *Server) fetchDirectMessagesLive(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	ids, err := extractLiveMessageIDs(r.body)
	if err != nil {
		return nil, err
	}
	path := "/webim/2/direct_messages/show_batch.json"
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, path)
	if err != nil {
		return nil, err
	}
	v := url.Values{
		"is_complete": {"1"},
		"is_encoded":  {"0"},
		"dmids":       {strings.Join(ids, ",")},
		"source":      {"209678993"},
		"t":           {strconv.FormatInt(time.Now().UnixMilli(), 10)},
	}
	val, err := doWebIMUpstream(r.Context(), http.MethodGet, dmAPIBase+path+"?"+v.Encode(), sess.Cookies, nil)
	if err != nil {
		return nil, err
	}
	var payload map[string]any
	switch typed := val.(type) {
	case map[string]any:
		payload = typed
		if _, hasDM := payload["direct_messages"]; !hasDM {
			if _, hasMsg := payload["messages"]; !hasMsg {
				if dataList, ok := payload["data"].([]any); ok {
					payload = map[string]any{"direct_messages": dataList}
				}
			}
		}
	case []any:
		payload = map[string]any{"direct_messages": typed}
	default:
		payload = map[string]any{}
	}
	parsed := parseDMUpstreamMessages(accountID, "", payload, "")
	out := make([]object, 0, len(parsed))
	for _, msg := range parsed {
		peerUID := msg.SenderUID
		if sess.UID != "" && msg.SenderUID == sess.UID && msg.RecipientUID != "" {
			peerUID = msg.RecipientUID
		}
		if s.orm != nil && peerUID != "" {
			_ = s.saveDMMessagesDB(r.Context(), accountID, peerUID, []models.DirectMessage{msg}, 0)
		}
		out = append(out, formatDMMessageRow(msg))
	}
	return object{"messages": out}, nil
}

func (s *Server) resolveShortUrl(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	shortURL := strings.TrimSpace(r.q.Get("url"))
	if !tcnShortURLPattern.MatchString(shortURL) {
		return nil, apiError{400, "INVALID_SHORT_URL", "Only http(s)://t.cn/<code> links can be resolved"}
	}
	path := "/webim/2/short_url/info.json"
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, path)
	if err != nil {
		return nil, err
	}
	v := url.Values{
		"url_short": {shortURL},
		"source":    {"209678993"},
		"t":         {strconv.FormatInt(time.Now().UnixMilli(), 10)},
	}
	payload, err := fetchWebIMUpstreamMap(r.Context(), dmAPIBase+path+"?"+v.Encode(), sess.Cookies)
	if err != nil {
		return nil, err
	}
	urls, _ := payload["urls"].([]any)
	if len(urls) == 0 {
		return nil, apiError{404, "SHORT_URL_NOT_FOUND", "Short URL metadata was not returned by Weibo"}
	}
	first, _ := urls[0].(map[string]any)
	if first == nil {
		return nil, apiError{404, "SHORT_URL_NOT_FOUND", "Short URL metadata was not returned by Weibo"}
	}
	return object{
		"urlShort":    firstString(first["url_short"], shortURL),
		"urlLong":     dmAnyString(first["url_long"]),
		"title":       dmAnyString(first["title"]),
		"description": dmAnyString(first["description"]),
		"type":        dmAnyInt(first["type"]),
		"result":      dmAnyBool(first["result"]),
	}, nil
}

func firstString(v any, fallback string) string {
	if s := dmAnyString(v); s != "" {
		return s
	}
	return fallback
}

func isAllowedEmojiAssetURL(raw string) (string, bool) {
	trimmed := strings.TrimSpace(raw)
	if strings.HasPrefix(trimmed, "//") {
		trimmed = "https:" + trimmed
	}
	u, err := url.Parse(trimmed)
	if err != nil || (u.Scheme != "https" && u.Scheme != "http") || u.Port() != "" || u.User != nil {
		return "", false
	}
	u.Scheme = "https"
	host := strings.ToLower(u.Hostname())
	if !strings.HasSuffix(host, ".sinajs.cn") && !strings.HasSuffix(host, ".sinaimg.cn") {
		return "", false
	}
	return u.String(), true
}

func (s *Server) resolvedEmojiManifestPath() string {
	if s.emojiManifestPath != "" {
		return s.emojiManifestPath
	}
	return filepath.Join("data", "weibo-emotions-manifest.json")
}

func cloneEmojiState(st *emojiManifestState) emojiManifestState {
	if st == nil || st.Emojis == nil {
		return emojiManifestState{Emojis: map[string]string{}}
	}
	return emojiManifestState{Emojis: maps.Clone(st.Emojis), UpdatedAt: st.UpdatedAt}
}

func (s *Server) readEmojiManifestState() emojiManifestState {
	s.emojiMu.RLock()
	cached := s.emojiCache
	s.emojiMu.RUnlock()
	if cached != nil {
		return cloneEmojiState(cached)
	}

	s.emojiMu.Lock()
	defer s.emojiMu.Unlock()
	if s.emojiCache != nil {
		return cloneEmojiState(s.emojiCache)
	}
	raw, err := os.ReadFile(s.resolvedEmojiManifestPath())
	if err != nil {
		return emojiManifestState{Emojis: map[string]string{}}
	}
	var loaded emojiManifestState
	if json.Unmarshal(raw, &loaded) != nil || loaded.Emojis == nil {
		return emojiManifestState{Emojis: map[string]string{}}
	}
	s.emojiCache = &loaded
	return cloneEmojiState(&loaded)
}

func (s *Server) emojiManifest(r *request) (any, error) {
	state := s.readEmojiManifestState()
	return object{
		"emojis":    state.Emojis,
		"updatedAt": state.UpdatedAt,
		"count":     len(state.Emojis),
	}, nil
}

func (s *Server) syncWeiboEmojis(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	path := "/webim/emotions.json"
	sess, err := s.webIMAccountSession(r.Context(), r.owner, accountID, path)
	if err != nil {
		return nil, err
	}
	target := fmt.Sprintf("%s%s?source=209678993&t=%d", dmAPIBase, path, time.Now().UnixMilli())
	val, err := doWebIMUpstream(r.Context(), http.MethodGet, target, sess.Cookies, nil)
	if err != nil {
		return nil, err
	}
	var items []any
	switch typed := val.(type) {
	case []any:
		items = typed
	case map[string]any:
		if list, ok := typed["emotions"].([]any); ok {
			items = list
		} else if list, ok := typed["data"].([]any); ok {
			items = list
		}
	}
	if items == nil {
		return nil, apiError{502, "DM_UPSTREAM_INVALID", "Unexpected emoji list format from Weibo"}
	}
	s.emojiSyncMu.Lock()
	defer s.emojiSyncMu.Unlock()

	prev := s.readEmojiManifestState()
	merged := make(map[string]string, len(prev.Emojis)+len(items))
	maps.Copy(merged, prev.Emojis)
	added := 0
	for _, entry := range items {
		m, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		phrase := strings.TrimSpace(dmFirstStr(m, "phrase", "value"))
		code := strings.TrimSuffix(strings.TrimPrefix(phrase, "["), "]")
		if code == "" || strings.ContainsAny(code, "[]\r\n") {
			continue
		}
		assetURL, ok := isAllowedEmojiAssetURL(dmAnyString(m["url"]))
		if !ok {
			assetURL, ok = isAllowedEmojiAssetURL(dmAnyString(m["icon"]))
		}
		if !ok {
			continue
		}
		if _, existed := merged[code]; !existed {
			added++
		}
		merged[code] = assetURL
	}

	now := time.Now().Unix()
	nextState := emojiManifestState{Emojis: merged, UpdatedAt: &now}
	manifestPath := s.resolvedEmojiManifestPath()
	manifestDir := filepath.Dir(manifestPath)
	if err := os.MkdirAll(manifestDir, 0o755); err == nil {
		if encoded, mErr := json.Marshal(nextState); mErr == nil {
			if tmpFile, cErr := os.CreateTemp(manifestDir, "weibo-emotions-manifest-*.tmp"); cErr == nil {
				tmpPath := tmpFile.Name()
				_, wErr := tmpFile.Write(encoded)
				closeErr := tmpFile.Close()
				if wErr == nil && closeErr == nil {
					_ = os.Chmod(tmpPath, 0o600)
					if os.Rename(tmpPath, manifestPath) != nil {
						_ = os.Remove(tmpPath)
					}
				} else {
					_ = os.Remove(tmpPath)
				}
			}
		}
	}
	s.emojiMu.Lock()
	s.emojiCache = &nextState
	s.emojiMu.Unlock()

	return object{
		"ok":        true,
		"total":     len(nextState.Emojis),
		"added":     added,
		"updatedAt": nextState.UpdatedAt,
		"emojis":    maps.Clone(nextState.Emojis),
	}, nil
}
