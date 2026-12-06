package viewer

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
	"weibogroup/internal/weiboclient"
)

var (
	dmAPIBase    = "https://api.weibo.com"
	dmUIDPattern = regexp.MustCompile(`^[1-9][0-9]{0,29}$`)
	dmHTTPClient = &http.Client{
		Transport: weiboclient.NewWeiboHTTPTransport(),
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}
)

const dmCacheMaxEntries = 256

type dmCacheEntry struct {
	expiresAt time.Time
	value     any
}

type dmMemoryCache struct {
	mu      sync.Mutex
	entries map[string]dmCacheEntry
}

func (c *dmMemoryCache) invalidate(accountID, uid string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.entries == nil {
		return
	}
	delete(c.entries, "contacts:"+accountID)
	prefix := "thread:" + accountID + ":" + uid + ":"
	for k := range c.entries {
		if strings.HasPrefix(k, prefix) {
			delete(c.entries, k)
		}
	}
}

func (s *Server) registerDirectMessages() {
	for _, prefix := range []string{"/api/ui", "/api/v1"} {
		s.route("messages", "GET", prefix+"/accounts/{accountId}/direct-messages/contacts", s.directMessageContacts)
		s.route("messages", "GET", prefix+"/accounts/{accountId}/direct-messages/{uid}/messages", s.directMessageHistory)
		s.route("read-state", "POST", prefix+"/accounts/{accountId}/direct-messages/{uid}/read", s.markDirectMessageRead)
	}
}

type dmSessionRow struct {
	Cookies  string `gorm:"column:cookies"`
	UID      string `gorm:"column:uid"`
	Archived bool   `gorm:"column:archived"`
}

func (s *Server) dmAccountSession(ctx context.Context, owner, accountID string) (dmSessionRow, error) {
	var row dmSessionRow
	err := s.gdb(ctx).Model(&models.Account{}).
		Where("owner_user_id = ? AND account_id = ?", owner, accountID).
		Select("COALESCE(cookies_json, '') AS cookies, COALESCE(uid, '') AS uid, archived_at IS NOT NULL AS archived").
		Take(&row).Error
	if isNotFound(err) {
		return dmSessionRow{}, accountMissing
	}
	if err != nil {
		return dmSessionRow{}, err
	}
	row.UID = strings.TrimSpace(row.UID)
	return row, nil
}

func canFetchLiveDM(sess dmSessionRow) bool {
	if sess.Archived || sess.Cookies == "" {
		return false
	}
	u, err := url.Parse(dmAPIBase + "/webim/2/direct_messages/contacts.json")
	return err == nil && mediaCookies(sess.Cookies, u) != ""
}

func fetchDMUpstreamJSON(ctx context.Context, target, cookies string) (map[string]any, error) {
	u, err := url.Parse(target)
	if err != nil {
		return nil, err
	}
	cookie := mediaCookies(cookies, u)
	if cookie == "" {
		return nil, apiError{400, "DM_COOKIES_REQUIRED", "Saved Weibo login cookies are required to sync direct messages"}
	}
	reqCtx, cancel := context.WithTimeout(ctx, viewerRequestTimeout("WEIBO_REQUEST_TIMEOUT_MS", 15*time.Second))
	defer cancel()
	req, err := http.NewRequestWithContext(reqCtx, "GET", target, nil)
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
	resp, err := dmHTTPClient.Do(req)
	if err != nil {
		return nil, apiError{502, "DM_UPSTREAM_UNAVAILABLE", "Could not reach Weibo direct message service"}
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, 4*1024*1024+1))
	if err != nil || len(data) > 4*1024*1024 {
		return nil, apiError{502, "DM_UPSTREAM_INVALID", "Invalid response from Weibo direct message service"}
	}
	var payload map[string]any
	dec := json.NewDecoder(strings.NewReader(string(data)))
	dec.UseNumber()
	if resp.StatusCode < 200 || resp.StatusCode >= 300 || dec.Decode(&payload) != nil {
		return nil, apiError{502, "DM_UPSTREAM_FAILED", "Weibo direct message service returned an error"}
	}
	if payload["error"] != nil || payload["error_code"] != nil {
		code := dmAnyInt(payload["error_code"])
		msg := dmAnyString(payload["error"])
		if isWeiboAuthError(code, msg) {
			return nil, apiError{400, "WEIBO_SESSION_EXPIRED", "Weibo account session expired; please re-login in Admin"}
		}
		return nil, apiError{502, "DM_UPSTREAM_REJECTED", "Weibo rejected the direct message read request"}
	}
	return payload, nil
}

func dmAnyString(v any) string {
	switch x := v.(type) {
	case string:
		return strings.TrimSpace(x)
	case json.Number:
		return x.String()
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) || math.Trunc(x) != x {
			return ""
		}
		return strconv.FormatInt(int64(x), 10)
	case int64:
		return strconv.FormatInt(x, 10)
	case int:
		return strconv.Itoa(x)
	default:
		return ""
	}
}

func dmAnyInt(v any) int {
	switch x := v.(type) {
	case int:
		return x
	case int64:
		return int(x)
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0
		}
		return int(math.Trunc(x))
	case json.Number:
		if n, err := x.Int64(); err == nil {
			return int(n)
		}
	case string:
		if n, err := strconv.Atoi(strings.TrimSpace(x)); err == nil {
			return n
		}
	}
	return 0
}

func dmAnyBool(v any) bool {
	switch x := v.(type) {
	case bool:
		return x
	case float64:
		return x != 0
	case json.Number:
		return x.String() != "0" && x.String() != ""
	case string:
		s := strings.TrimSpace(strings.ToLower(x))
		return s == "true" || s == "1"
	default:
		return false
	}
}

func parseDMTimestamp(unixCandidate, dateCandidate any) int64 {
	if n := dmAnyInt(unixCandidate); n > 0 {
		ts := int64(n)
		if ts > 1_000_000_000_000 {
			ts /= 1000
		}
		return ts
	}
	if raw := dmAnyString(dateCandidate); raw != "" {
		if ts, err := strconv.ParseInt(raw, 10, 64); err == nil && ts > 0 {
			if ts > 1_000_000_000_000 {
				ts /= 1000
			}
			return ts
		}
		for _, layout := range []string{time.RubyDate, time.RFC1123Z, time.RFC3339} {
			if t, err := time.Parse(layout, raw); err == nil {
				return t.Unix()
			}
		}
	}
	return 0
}

func compareDecimalStrings(a, b string) int {
	a = strings.TrimLeft(strings.TrimSpace(a), "0")
	b = strings.TrimLeft(strings.TrimSpace(b), "0")
	if len(a) != len(b) {
		if len(a) < len(b) {
			return -1
		}
		return 1
	}
	return strings.Compare(a, b)
}

func escapeLikePattern(q string) string {
	return strings.NewReplacer(`\`, `\\`, `%`, `\%`, `_`, `\_`).Replace(q)
}

func parseDMContactThreads(accountID string, payload map[string]any) []models.DirectMessageThread {
	return parseDMContactThreadsFlag(accountID, payload, false)
}

func parseUnfollowedDMContactThreads(accountID string, payload map[string]any) []models.DirectMessageThread {
	return parseDMContactThreadsFlag(accountID, payload, true)
}

func parseDMContactThreadsFlag(accountID string, payload map[string]any, unfollowed bool) []models.DirectMessageThread {
	rawContacts, _ := payload["contacts"].([]any)
	now := time.Now().Unix()
	seen := make(map[string]bool, len(rawContacts))
	threads := make([]models.DirectMessageThread, 0, len(rawContacts))
	for _, entry := range rawContacts {
		item, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		userMap, _ := item["user"].(map[string]any)
		if userMap == nil {
			userMap = item
		}
		if dmAnyBool(item["is_folder"]) || dmAnyBool(userMap["is_folder"]) {
			continue
		}
		if typ := dmAnyInt(userMap["type"]); typ != 0 && typ != 1 {
			continue
		}
		if dmAnyString(userMap["gid"]) != "" && dmAnyInt(userMap["type"]) != 1 {
			continue
		}
		uid := dmAnyString(userMap["idstr"])
		if uid == "" {
			uid = dmAnyString(userMap["idStr"])
		}
		if uid == "" {
			uid = dmAnyString(userMap["id"])
		}
		if uid == "" {
			uid = dmAnyString(item["uid"])
		}
		if !dmUIDPattern.MatchString(uid) || seen[uid] {
			continue
		}
		seen[uid] = true

		screenName := dmAnyString(userMap["screen_name"])
		if screenName == "" {
			screenName = dmAnyString(userMap["name"])
		}
		if screenName == "" {
			screenName = uid
		}
		avatarURL := dmAnyString(userMap["avatar_hd"])
		if avatarURL == "" {
			avatarURL = dmAnyString(userMap["avatar_large"])
		}
		if avatarURL == "" {
			avatarURL = dmAnyString(userMap["profile_image_url"])
		}
		verified := 0
		if dmAnyBool(userMap["verified"]) {
			verified = 1
		}

		msgMap, _ := item["message"].(map[string]any)
		if msgMap == nil {
			msgMap, _ = item["direct_message"].(map[string]any)
		}
		if msgMap == nil {
			msgMap, _ = item["last_msg"].(map[string]any)
		}
		lastMessage := ""
		var lastMessageTime int64
		var lastMID *string
		if msgMap != nil {
			lastMessage = dmAnyString(msgMap["text"])
			if lastMessage == "" {
				lastMessage = dmAnyString(msgMap["content"])
			}
			lastMessageTime = parseDMTimestamp(msgMap["time"], msgMap["created_at"])
			for _, k := range []string{"idstr", "id", "mid"} {
				if id := dmAnyString(msgMap[k]); dmUIDPattern.MatchString(id) {
					lastMID = &id
					break
				}
			}
		}
		if lastMessageTime == 0 {
			lastMessageTime = parseDMTimestamp(item["timestamp"], item["updated_at"])
		}
		unreadCount := dmAnyInt(item["unread_count"])
		if unreadCount == 0 {
			unreadCount = dmAnyInt(userMap["unread_count"])
		}

		isUnfollowed := 0
		if unfollowed {
			isUnfollowed = 1
		}

		threads = append(threads, models.DirectMessageThread{
			AccountID:       accountID,
			PeerUID:         uid,
			PeerScreenName:  screenName,
			PeerAvatarURL:   avatarURL,
			PeerVerified:    verified,
			PeerDescription: dmAnyString(userMap["description"]),
			LastMessageID:   lastMID,
			LastMessageText: lastMessage,
			LastMessageTime: lastMessageTime,
			UnreadCount:     unreadCount,
			Tracked:         1,
			IsUnfollowed:    isUnfollowed,
			CreatedAt:       now,
			UpdatedAt:       now,
		})
	}
	return threads
}

func parseDMUpstreamMessages(accountID, peerUID string, payload map[string]any, maxID string) []models.DirectMessage {
	rawList, _ := payload["direct_messages"].([]any)
	if len(rawList) == 0 {
		rawList, _ = payload["messages"].([]any)
	}
	now := time.Now().Unix()
	msgs := make([]models.DirectMessage, 0, len(rawList))
	seen := make(map[string]bool, len(rawList))

	for _, entry := range rawList {
		item, ok := entry.(map[string]any)
		if !ok {
			continue
		}
		mid := dmAnyString(item["idstr"])
		if mid == "" {
			mid = dmAnyString(item["id"])
		}
		if mid == "" {
			mid = dmAnyString(item["mid"])
		}
		if !dmUIDPattern.MatchString(mid) || (maxID != "" && mid == maxID) || seen[mid] {
			continue
		}
		seen[mid] = true

		senderMap, _ := item["sender"].(map[string]any)
		recipientMap, _ := item["recipient"].(map[string]any)

		senderUID := dmAnyString(item["sender_id"])
		if senderUID == "" && senderMap != nil {
			senderUID = dmAnyString(senderMap["idstr"])
			if senderUID == "" {
				senderUID = dmAnyString(senderMap["id"])
			}
		}
		senderName := dmAnyString(item["sender_screen_name"])
		if senderName == "" && senderMap != nil {
			senderName = dmAnyString(senderMap["screen_name"])
			if senderName == "" {
				senderName = dmAnyString(senderMap["name"])
			}
		}
		senderAvatar := ""
		if senderMap != nil {
			senderAvatar = dmAnyString(senderMap["avatar_hd"])
			if senderAvatar == "" {
				senderAvatar = dmAnyString(senderMap["avatar_large"])
			}
			if senderAvatar == "" {
				senderAvatar = dmAnyString(senderMap["profile_image_url"])
			}
		}
		recipientUID := dmAnyString(item["recipient_id"])
		if recipientUID == "" && recipientMap != nil {
			recipientUID = dmAnyString(recipientMap["idstr"])
			if recipientUID == "" {
				recipientUID = dmAnyString(recipientMap["id"])
			}
		}
		content := dmAnyString(item["text"])
		if content == "" {
			content = dmAnyString(item["content"])
		}
		msgTime := parseDMTimestamp(item["time"], item["created_at"])

		assets := make([]object, 0)
		for _, field := range []string{"att_ids", "fids"} {
			if list, ok := item[field].([]any); ok {
				for _, rawFID := range list {
					fid := dmAnyString(rawFID)
					if fid == "" {
						continue
					}
					assets = append(assets, object{
						"assetType": "fid",
						"assetKey":  fid,
						"url":       weiboclient.FileMSGetURL(fid),
						"fid":       fid,
					})
				}
			}
		}
		rawBytes, _ := json.Marshal(item)

		msgs = append(msgs, models.DirectMessage{
			AccountID:       accountID,
			PeerUID:         peerUID,
			MessageID:       mid,
			SenderUID:       senderUID,
			SenderName:      senderName,
			SenderAvatarURL: senderAvatar,
			RecipientUID:    recipientUID,
			Content:         content,
			MessageTime:     msgTime,
			MediaType:       dmAnyInt(item["media_type"]),
			AssetsJSON:      jsonBytes(assets),
			RawJSON:         rawBytes,
			CreatedAt:       now,
			UpdatedAt:       now,
		})
	}
	sort.Slice(msgs, func(i, j int) bool {
		return compareDecimalStrings(msgs[i].MessageID, msgs[j].MessageID) < 0
	})
	return msgs
}

func (s *Server) upsertDMThreadsDB(ctx context.Context, accountID string, threads []models.DirectMessageThread) error {
	if s.orm == nil || len(threads) == 0 {
		return nil
	}
	for i := range threads {
		threads[i].AccountID = accountID
	}
	return s.gdb(ctx).Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "account_id"}, {Name: "peer_uid"}},
		DoUpdates: clause.Assignments(map[string]any{
			"peer_screen_name":  gorm.Expr("excluded.peer_screen_name"),
			"peer_avatar_url":   gorm.Expr("excluded.peer_avatar_url"),
			"peer_verified":     gorm.Expr("excluded.peer_verified"),
			"peer_description":  gorm.Expr("excluded.peer_description"),
			"unread_count":      gorm.Expr("excluded.unread_count"),
			"is_unfollowed":     gorm.Expr("excluded.is_unfollowed"),
			"last_message_id":   gorm.Expr("CASE WHEN excluded.last_message_time >= direct_message_threads.last_message_time AND excluded.last_message_id IS NOT NULL THEN excluded.last_message_id ELSE direct_message_threads.last_message_id END"),
			"last_message_text": gorm.Expr("CASE WHEN excluded.last_message_time >= direct_message_threads.last_message_time AND excluded.last_message_text <> '' THEN excluded.last_message_text ELSE direct_message_threads.last_message_text END"),
			"last_message_time": gorm.Expr("GREATEST(direct_message_threads.last_message_time, excluded.last_message_time)"),
			"updated_at":        gorm.Expr("excluded.updated_at"),
		}),
	}).CreateInBatches(&threads, 100).Error
}

func (s *Server) saveDMMessagesDB(ctx context.Context, accountID, peerUID string, msgs []models.DirectMessage, syncedAt int64) error {
	if s.orm == nil {
		return nil
	}
	now := time.Now().Unix()
	return s.txGorm(ctx, func(tx *gorm.DB) error {
		seed := models.DirectMessageThread{
			AccountID:      accountID,
			PeerUID:        peerUID,
			PeerScreenName: peerUID,
			Tracked:        1,
			CreatedAt:      now,
			UpdatedAt:      now,
		}
		if err := tx.Clauses(clause.OnConflict{DoNothing: true}).Create(&seed).Error; err != nil {
			return err
		}
		if len(msgs) > 0 {
			for i := range msgs {
				msgs[i].AccountID = accountID
				msgs[i].PeerUID = peerUID
			}
			if err := tx.Clauses(clause.OnConflict{
				Columns: []clause.Column{{Name: "account_id"}, {Name: "peer_uid"}, {Name: "message_id"}},
				DoUpdates: clause.Assignments(map[string]any{
					"sender_name":       gorm.Expr("CASE WHEN excluded.sender_name <> '' THEN excluded.sender_name ELSE direct_messages.sender_name END"),
					"sender_avatar_url": gorm.Expr("CASE WHEN excluded.sender_avatar_url <> '' THEN excluded.sender_avatar_url ELSE direct_messages.sender_avatar_url END"),
					"content":           gorm.Expr("excluded.content"),
					"message_time":      gorm.Expr("GREATEST(direct_messages.message_time, excluded.message_time)"),
					"media_type":        gorm.Expr("excluded.media_type"),
					"assets_json":       gorm.Expr("excluded.assets_json"),
					"raw_json":          gorm.Expr("excluded.raw_json"),
					"updated_at":        gorm.Expr("excluded.updated_at"),
				}),
			}).CreateInBatches(&msgs, 100).Error; err != nil {
				return err
			}
		}
		var total int64
		if err := tx.Model(&models.DirectMessage{}).
			Where("account_id = ? AND peer_uid = ?", accountID, peerUID).
			Count(&total).Error; err != nil {
			return err
		}
		updates := map[string]any{
			"message_count": int(total),
			"updated_at":    now,
		}
		if syncedAt > 0 {
			updates["synced_at"] = syncedAt
		}
		var newest models.DirectMessage
		err := tx.Model(&models.DirectMessage{}).
			Where("account_id = ? AND peer_uid = ?", accountID, peerUID).
			Order(models.MessageIDOrderFor("message_id") + " DESC").
			Take(&newest).Error
		if err == nil {
			updates["last_message_id"] = newest.MessageID
			updates["last_message_text"] = newest.Content
			if newest.MessageTime > 0 {
				updates["last_message_time"] = gorm.Expr("GREATEST(last_message_time, ?)", newest.MessageTime)
			}
		} else if !isNotFound(err) {
			return err
		}
		return tx.Model(&models.DirectMessageThread{}).
			Where("account_id = ? AND peer_uid = ?", accountID, peerUID).
			Updates(updates).Error
	})
}

func (s *Server) persistSentDirectMessage(ctx context.Context, accountID, selfUID, peerUID, mid, content, fid string, upload *chatUpload) {
	if s.orm == nil || !dmUIDPattern.MatchString(mid) {
		return
	}
	now := time.Now().Unix()
	text := content
	mediaType := 0
	assets := make([]object, 0, 1)
	if upload != nil {
		text = "分享图片"
		mediaType = 1
	}
	if fid != "" {
		assets = append(assets, object{
			"assetType": "fid",
			"assetKey":  fid,
			"url":       weiboclient.FileMSGetURL(fid),
			"fid":       fid,
		})
	}
	msg := models.DirectMessage{
		AccountID:    accountID,
		PeerUID:      peerUID,
		MessageID:    mid,
		SenderUID:    selfUID,
		RecipientUID: peerUID,
		Content:      text,
		MessageTime:  now,
		MediaType:    mediaType,
		AssetsJSON:   jsonBytes(assets),
		RawJSON:      jsonBytes(object{"idstr": mid, "text": text, "sender_id": selfUID, "recipient_id": peerUID}),
		CreatedAt:    now,
		UpdatedAt:    now,
	}
	_ = s.saveDMMessagesDB(ctx, accountID, peerUID, []models.DirectMessage{msg}, 0)
}

func formatDMContactRow(t models.DirectMessageThread) object {
	return object{
		"uid":             t.PeerUID,
		"screenName":      t.PeerScreenName,
		"avatarUrl":       t.PeerAvatarURL,
		"verified":        t.PeerVerified != 0,
		"description":     t.PeerDescription,
		"lastMessage":     t.LastMessageText,
		"lastMessageTime": t.LastMessageTime,
		"unreadCount":     t.UnreadCount,
		"isUnfollowed":    t.IsUnfollowed != 0,
		"messageCount":    t.MessageCount,
		"syncedAt":        t.SyncedAt,
	}
}

func formatDMMessageRow(m models.DirectMessage) object {
	var assets any = []any{}
	if len(m.AssetsJSON) > 0 {
		_ = json.Unmarshal(m.AssetsJSON, &assets)
	}
	return object{
		"messageId":       m.MessageID,
		"senderUid":       m.SenderUID,
		"senderName":      m.SenderName,
		"senderAvatarUrl": m.SenderAvatarURL,
		"recipientUid":    m.RecipientUID,
		"content":         m.Content,
		"messageTime":     m.MessageTime,
		"mediaType":       m.MediaType,
		"assets":          assets,
	}
}

func (s *Server) queryDMContactsDB(ctx context.Context, accountID, q string, limit int) ([]models.DirectMessageThread, error) {
	tx := s.gdb(ctx).Model(&models.DirectMessageThread{}).Where("account_id = ?", accountID)
	if trimmed := strings.TrimSpace(q); trimmed != "" {
		pat := "%" + escapeLikePattern(trimmed) + "%"
		sub := s.gdb(ctx).Model(&models.DirectMessage{}).
			Select("peer_uid").
			Where("account_id = ? AND content ILIKE ?", accountID, pat)
		tx = tx.Where(
			"peer_screen_name ILIKE ? OR peer_uid ILIKE ? OR last_message_text ILIKE ? OR peer_uid IN (?)",
			pat, pat, pat, sub,
		)
	}
	var rows []models.DirectMessageThread
	err := tx.Order("last_message_time DESC, peer_screen_name ASC, peer_uid ASC").Limit(limit).Find(&rows).Error
	return rows, err
}

func (s *Server) directMessageContacts(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	sess, err := s.dmAccountSession(r.Context(), r.owner, accountID)
	if err != nil {
		return nil, err
	}
	count := clampInt(dmAnyInt(r.q.Get("count")), 1, 200, 100)
	refresh := r.q.Get("refresh") == "1"
	q := strings.TrimSpace(r.q.Get("q"))

	rows, err := s.queryDMContactsDB(r.Context(), accountID, q, count)
	if err != nil {
		return nil, err
	}
	if refresh || (len(rows) == 0 && q == "") {
		if canFetchLiveDM(sess) {
			nowMs := time.Now().UnixMilli()
			target := fmt.Sprintf(
				"%s/webim/2/direct_messages/contacts.json?special_source=3&add_virtual_user=3,4&is_include_group=0&need_back=0,0&is_include_folder=1&count=%d&source=209678993&t=%d",
				dmAPIBase,
				count,
				nowMs,
			)
			payload, liveErr := fetchDMUpstreamJSON(r.Context(), target, sess.Cookies)
			var combined []models.DirectMessageThread
			seenUIDs := make(map[string]bool)
			if liveErr == nil {
				for _, th := range parseDMContactThreads(accountID, payload) {
					seenUIDs[th.PeerUID] = true
					combined = append(combined, th)
				}
			}
			unfollowedTarget := fmt.Sprintf(
				"%s/webim/2/direct_messages/public/contacts.json?count=%d&cursor=0&source=209678993&t=%d",
				dmAPIBase,
				count,
				nowMs,
			)
			unfollowedPayload, unfollowedErr := fetchDMUpstreamJSON(r.Context(), unfollowedTarget, sess.Cookies)
			if unfollowedErr == nil {
				for _, th := range parseUnfollowedDMContactThreads(accountID, unfollowedPayload) {
					if !seenUIDs[th.PeerUID] {
						seenUIDs[th.PeerUID] = true
						combined = append(combined, th)
					}
				}
			}
			if len(combined) > 0 {
				_ = s.upsertDMThreadsDB(r.Context(), accountID, combined)
				if refreshed, qErr := s.queryDMContactsDB(r.Context(), accountID, q, count); qErr == nil {
					rows = refreshed
				}
			} else if liveErr != nil && unfollowedErr != nil && len(rows) == 0 && refresh {
				return nil, liveErr
			}
		} else if refresh && len(rows) == 0 {
			return nil, apiError{400, "DM_COOKIES_REQUIRED", "Saved Weibo login cookies are required to sync direct messages"}
		}
	}

	contacts := make([]object, 0, len(rows))
	for _, row := range rows {
		contacts = append(contacts, formatDMContactRow(row))
	}
	return object{"contacts": contacts}, nil
}

func (s *Server) directMessageHistory(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	uid := r.PathValue("uid")
	sess, err := s.dmAccountSession(r.Context(), r.owner, accountID)
	if err != nil {
		return nil, err
	}
	count := clampInt(dmAnyInt(r.q.Get("count")), 1, 100, 30)
	maxID := strings.TrimSpace(r.q.Get("maxId"))
	q := strings.TrimSpace(r.q.Get("q"))
	refresh := r.q.Get("refresh") == "1"
	backfill := r.q.Get("backfill") == "1"

	var dbTotal int64
	isUnfollowed := false
	if s.orm != nil {
		var threadMeta struct {
			IsUnfollowed int `gorm:"column:is_unfollowed"`
		}
		if mErr := s.gdb(r.Context()).Model(&models.DirectMessageThread{}).
			Select("is_unfollowed").
			Where("account_id = ? AND peer_uid = ?", accountID, uid).
			Take(&threadMeta).Error; mErr == nil {
			isUnfollowed = threadMeta.IsUnfollowed != 0
		}
	}
	if q == "" && maxID == "" {
		_ = s.gdb(r.Context()).Model(&models.DirectMessage{}).
			Where("account_id = ? AND peer_uid = ?", accountID, uid).
			Count(&dbTotal).Error
	}

	canBackfill := canFetchLiveDM(sess)
	shouldFetchLive := q == "" && (refresh || (backfill && maxID != "") || (maxID == "" && dbTotal == 0))
	if shouldFetchLive && canBackfill {
		fetchDMPath := func(path string, extraPublic bool) ([]models.DirectMessage, error) {
			v := url.Values{
				"uid":           {uid},
				"count":         {strconv.Itoa(count)},
				"convert_emoji": {"1"},
				"source":        {"209678993"},
				"t":             {strconv.FormatInt(time.Now().UnixMilli(), 10)},
			}
			if extraPublic {
				v.Set("is_encoded", "0")
				v.Set("decodetime", "1")
			}
			if backfill && maxID != "" {
				v.Set("max_id", maxID)
			}
			payload, err := fetchDMUpstreamJSON(r.Context(), dmAPIBase+path+"?"+v.Encode(), sess.Cookies)
			if err != nil {
				return nil, err
			}
			return parseDMUpstreamMessages(accountID, uid, payload, maxID), nil
		}

		primaryPath := "/webim/2/direct_messages/conversation.json"
		secondaryPath := "/webim/2/direct_messages/public/conversation.json"
		if isUnfollowed {
			primaryPath, secondaryPath = secondaryPath, primaryPath
		}
		parsed, liveErr := fetchDMPath(primaryPath, isUnfollowed)
		if (liveErr != nil || len(parsed) == 0) && (!backfill || maxID == "") {
			if fallbackParsed, fbErr := fetchDMPath(secondaryPath, !isUnfollowed); fbErr == nil && (liveErr != nil || len(fallbackParsed) > 0) {
				parsed = fallbackParsed
				liveErr = nil
			}
		}
		if liveErr == nil {
			syncedAt := int64(0)
			if maxID == "" {
				syncedAt = time.Now().Unix()
			}
			_ = s.saveDMMessagesDB(r.Context(), accountID, uid, parsed, syncedAt)
		} else if dbTotal == 0 && (refresh || backfill) {
			return nil, liveErr
		}
	}

	tx := s.gdb(r.Context()).Model(&models.DirectMessage{}).
		Where("account_id = ? AND peer_uid = ?", accountID, uid)
	if q != "" {
		tx = tx.Where("content ILIKE ?", "%"+escapeLikePattern(q)+"%")
	}
	if maxID != "" {
		tx = tx.Where(models.MessageIDOrderFor("message_id")+" < ?", models.MessageIDOrderKey(maxID))
	}
	var rows []models.DirectMessage
	if err := tx.Order(models.MessageIDOrderFor("message_id") + " DESC").Limit(count + 1).Find(&rows).Error; err != nil {
		return nil, err
	}
	hasMoreDB := len(rows) > count
	if hasMoreDB {
		rows = rows[:count]
	}
	// Reverse newest-first DB slice into chronological oldest->newest order.
	for i, j := 0, len(rows)-1; i < j; i, j = i+1, j-1 {
		rows[i], rows[j] = rows[j], rows[i]
	}

	messages := make([]object, 0, len(rows))
	for _, row := range rows {
		messages = append(messages, formatDMMessageRow(row))
	}
	var nextMaxID any = nil
	if hasMoreDB && len(rows) > 0 {
		nextMaxID = rows[0].MessageID
	}
	var selfOut any = nil
	if sess.UID != "" {
		selfOut = sess.UID
	}
	return object{
		"messages":    messages,
		"nextMaxId":   nextMaxID,
		"selfUid":     selfOut,
		"canBackfill": canBackfill,
	}, nil
}

func (s *Server) markDirectMessageRead(r *request) (any, error) {
	accountID := r.PathValue("accountId")
	uid := r.PathValue("uid")
	if _, err := s.dmAccountSession(r.Context(), r.owner, accountID); err != nil {
		return nil, err
	}
	now := time.Now().Unix()
	_ = s.gdb(r.Context()).Model(&models.DirectMessageThread{}).
		Where("account_id = ? AND peer_uid = ?", accountID, uid).
		Updates(map[string]any{
			"unread_count":    0,
			"read_message_id": gorm.Expr("last_message_id"),
			"updated_at":      now,
		}).Error
	return object{"ok": true, "uid": uid, "unreadCount": 0}, nil
}

func clampInt(val, minVal, maxVal, fallback int) int {
	if val <= 0 {
		return fallback
	}
	if val < minVal {
		return minVal
	}
	if val > maxVal {
		return maxVal
	}
	return val
}
