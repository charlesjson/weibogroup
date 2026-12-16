package collector

import (
	"cmp"
	"context"
	"encoding/json"
	"log/slog"
	"sort"
	"strconv"
	"strings"
	"time"

	"gorm.io/gorm"
	"gorm.io/gorm/clause"
	"weibogroup/internal/models"
	"weibogroup/internal/weiboclient"
)

func parseCollectorDMTimestamp(unixCandidate, dateCandidate any) int64 {
	if n := asInt64Ptr(unixCandidate); n != nil && *n > 0 {
		ts := *n
		if ts > 1_000_000_000_000 {
			ts /= 1000
		}
		return ts
	}
	if raw := asStr(dateCandidate); raw != "" {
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

func asBoolVal(v any) bool {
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

// ParseDirectMessageContacts extracts 1-on-1 DM contact threads from Weibo's contacts.json payload.
func ParseDirectMessageContacts(accountID string, raw any) []models.DirectMessageThread {
	return parseDirectMessageContacts(accountID, raw, false)
}

// ParseUnfollowedDirectMessageContacts extracts unfollowed/stranger 1-on-1 DM threads from public/contacts.json.
func ParseUnfollowedDirectMessageContacts(accountID string, raw any) []models.DirectMessageThread {
	return parseDirectMessageContacts(accountID, raw, true)
}

func parseDirectMessageContacts(accountID string, raw any, unfollowed bool) []models.DirectMessageThread {
	root := weiboclient.Object(raw)
	if root == nil {
		return nil
	}
	arr, ok := root["contacts"].([]any)
	if !ok {
		return nil
	}
	now := time.Now().Unix()
	seen := make(map[string]bool, len(arr))
	threads := make([]models.DirectMessageThread, 0, len(arr))
	for _, entry := range arr {
		item := weiboclient.Object(entry)
		if item == nil {
			continue
		}
		userMap := weiboclient.Object(item["user"])
		if userMap == nil {
			userMap = item
		}
		if asBoolVal(item["is_folder"]) || asBoolVal(userMap["is_folder"]) {
			continue
		}
		tp := asIntPtr(userMap["type"])
		if tp != nil && *tp != 1 {
			continue
		}
		if asStr(userMap["gid"]) != "" && tp == nil {
			continue
		}
		uid := cmp.Or(asStr(userMap["idstr"]), asStr(userMap["idStr"]), asStr(userMap["id"]), asStr(item["uid"]))
		if !IsMessageID(uid) || seen[uid] {
			continue
		}
		seen[uid] = true

		screenName := cmp.Or(asStr(userMap["screen_name"]), asStr(userMap["name"]), uid)
		avatarURL := cmp.Or(asStr(userMap["avatar_hd"]), asStr(userMap["avatar_large"]), asStr(userMap["profile_image_url"]))
		verified := 0
		if asBoolVal(userMap["verified"]) {
			verified = 1
		}
		msgMap := weiboclient.Object(item["message"])
		if msgMap == nil {
			msgMap = weiboclient.Object(item["direct_message"])
		}
		if msgMap == nil {
			msgMap = weiboclient.Object(item["last_msg"])
		}
		lastText := ""
		var lastTime int64
		var lastMID *string
		if msgMap != nil {
			lastText = cmp.Or(asStr(msgMap["text"]), asStr(msgMap["content"]))
			lastTime = parseCollectorDMTimestamp(msgMap["time"], msgMap["created_at"])
			if id := cmp.Or(asStr(msgMap["idstr"]), ExtractMessageID(msgMap)); IsMessageID(id) {
				lastMID = &id
			}
		}
		if lastTime == 0 {
			lastTime = parseCollectorDMTimestamp(item["timestamp"], item["updated_at"])
		}
		unread := 0
		if u := asIntPtr(item["unread_count"]); u != nil && *u > 0 {
			unread = *u
		} else if u := asIntPtr(userMap["unread_count"]); u != nil && *u > 0 {
			unread = *u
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
			PeerDescription: asStr(userMap["description"]),
			LastMessageID:   lastMID,
			LastMessageText: lastText,
			LastMessageTime: lastTime,
			UnreadCount:     unread,
			Tracked:         1,
			IsUnfollowed:    isUnfollowed,
			CreatedAt:       now,
			UpdatedAt:       now,
		})
	}
	return threads
}

// ParseDirectMessages normalizes messages from Weibo's conversation.json response.
func ParseDirectMessages(accountID, peerUID string, raw any) []models.DirectMessage {
	root := weiboclient.Object(raw)
	if root == nil {
		return nil
	}
	rawList, ok := root["direct_messages"].([]any)
	if !ok || len(rawList) == 0 {
		rawList, _ = root["messages"].([]any)
	}
	if len(rawList) == 0 {
		return nil
	}
	now := time.Now().Unix()
	seen := make(map[string]bool, len(rawList))
	msgs := make([]models.DirectMessage, 0, len(rawList))
	for _, entry := range rawList {
		item := weiboclient.Object(entry)
		if item == nil {
			continue
		}
		mid := cmp.Or(asStr(item["idstr"]), asStr(item["id"]), asStr(item["mid"]))
		if !IsMessageID(mid) || seen[mid] {
			continue
		}
		seen[mid] = true

		senderMap := weiboclient.Object(item["sender"])
		recipientMap := weiboclient.Object(item["recipient"])

		senderUID := asStr(item["sender_id"])
		if senderUID == "" && senderMap != nil {
			senderUID = cmp.Or(asStr(senderMap["idstr"]), asStr(senderMap["id"]))
		}
		senderName := asStr(item["sender_screen_name"])
		if senderName == "" && senderMap != nil {
			senderName = cmp.Or(asStr(senderMap["screen_name"]), asStr(senderMap["name"]))
		}
		senderAvatar := ""
		if senderMap != nil {
			senderAvatar = cmp.Or(asStr(senderMap["avatar_hd"]), asStr(senderMap["avatar_large"]), asStr(senderMap["profile_image_url"]))
		}
		recipientUID := asStr(item["recipient_id"])
		if recipientUID == "" && recipientMap != nil {
			recipientUID = cmp.Or(asStr(recipientMap["idstr"]), asStr(recipientMap["id"]))
		}
		content := cmp.Or(asStr(item["text"]), asStr(item["content"]))
		msgTime := parseCollectorDMTimestamp(item["time"], item["created_at"])
		mediaType := 0
		if mt := asIntPtr(item["media_type"]); mt != nil {
			mediaType = *mt
		}

		assets := make([]map[string]any, 0)
		for _, field := range []string{"att_ids", "fids"} {
			if list, ok := item[field].([]any); ok {
				for _, rawFID := range list {
					fid := asStr(rawFID)
					if fid == "" {
						continue
					}
					assets = append(assets, map[string]any{
						"assetType": "fid",
						"assetKey":  fid,
						"url":       weiboclient.FileMSGetURL(fid),
						"fid":       fid,
					})
				}
			}
		}
		assetsBytes, _ := json.Marshal(assets)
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
			MediaType:       mediaType,
			AssetsJSON:      assetsBytes,
			RawJSON:         rawBytes,
			CreatedAt:       now,
			UpdatedAt:       now,
		})
	}
	sort.Slice(msgs, func(i, j int) bool {
		return CompareMID(msgs[i].MessageID, msgs[j].MessageID) < 0
	})
	return msgs
}

func (s *Store) UpsertDirectMessageThreads(ctx context.Context, accountID string, threads []models.DirectMessageThread) error {
	if len(threads) == 0 {
		return nil
	}
	byPeer := make(map[string]models.DirectMessageThread, len(threads))
	for _, t := range threads {
		t.AccountID = accountID
		byPeer[t.PeerUID] = t
	}
	ordered := make([]models.DirectMessageThread, 0, len(byPeer))
	for _, t := range byPeer {
		ordered = append(ordered, t)
	}
	sort.Slice(ordered, func(i, j int) bool {
		return ordered[i].PeerUID < ordered[j].PeerUID
	})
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
	}).CreateInBatches(&ordered, 100).Error
}

func (s *Store) SaveDirectMessages(ctx context.Context, accountID, peerUID string, msgs []models.DirectMessage, syncedAt int64) (int, error) {
	now := time.Now().Unix()
	if syncedAt <= 0 {
		syncedAt = now
	}
	saved := 0
	err := s.gdb(ctx).Transaction(func(tx *gorm.DB) error {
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
			byMID := make(map[string]models.DirectMessage, len(msgs))
			for _, m := range msgs {
				m.AccountID = accountID
				m.PeerUID = peerUID
				byMID[m.MessageID] = m
			}
			ordered := make([]models.DirectMessage, 0, len(byMID))
			for _, m := range byMID {
				ordered = append(ordered, m)
			}
			sort.Slice(ordered, func(i, j int) bool {
				return CompareMID(ordered[i].MessageID, ordered[j].MessageID) < 0
			})
			res := tx.Clauses(clause.OnConflict{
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
			}).CreateInBatches(&ordered, 100)
			if res.Error != nil {
				return res.Error
			}
			saved = int(res.RowsAffected)
		}

		var total int64
		if err := tx.Model(&models.DirectMessage{}).
			Where("account_id = ? AND peer_uid = ?", accountID, peerUID).
			Count(&total).Error; err != nil {
			return err
		}
		updates := map[string]any{
			"message_count": int(total),
			"synced_at":     syncedAt,
			"updated_at":    now,
		}
		var newest models.DirectMessage
		err := tx.Model(&models.DirectMessage{}).
			Select("message_id", "content", "message_time").
			Where("account_id = ? AND peer_uid = ?", accountID, peerUID).
			Order(models.MessageIDOrderFor("message_id") + " DESC").
			Take(&newest).Error
		if err == nil {
			updates["last_message_id"] = newest.MessageID
			updates["last_message_text"] = newest.Content
			if newest.MessageTime > 0 {
				updates["last_message_time"] = gorm.Expr("GREATEST(last_message_time, ?)", newest.MessageTime)
			}
		} else if !models.IsNotFound(err) {
			return err
		}
		return tx.Model(&models.DirectMessageThread{}).
			Where("account_id = ? AND peer_uid = ?", accountID, peerUID).
			Updates(updates).Error
	})
	return saved, err
}

func (s *Store) DueDirectMessageThreads(ctx context.Context, accountID string, limit int) ([]models.DirectMessageThread, error) {
	if limit <= 0 {
		limit = 15
	}
	var out []models.DirectMessageThread
	err := s.gdb(ctx).Model(&models.DirectMessageThread{}).
		Where("account_id = ? AND tracked = 1 AND (synced_at = 0 OR last_message_time > synced_at)", accountID).
		Order("last_message_time DESC, peer_uid ASC").
		Limit(limit).
		Find(&out).Error
	return out, err
}

func SyncDueDirectMessages(ctx context.Context, store *Store, client *WeiboClient, accountID string, maxThreads, pageCount int, log *slog.Logger) {
	if store == nil || client == nil || ctx.Err() != nil {
		return
	}
	threads, err := store.DueDirectMessageThreads(ctx, accountID, maxThreads)
	if err != nil {
		if log != nil {
			log.Warn("failed to load due DM threads", "err", err.Error())
		}
		return
	}
	for _, th := range threads {
		if ctx.Err() != nil {
			return
		}
		if client.Governor != nil && client.Governor.ShouldPauseBackgroundWork() {
			return
		}
		var raw any
		var err error
		var msgs []models.DirectMessage
		if th.IsUnfollowed != 0 {
			raw, err = client.QueryUnfollowedDirectMessages(ctx, th.PeerUID, "", pageCount)
			if err == nil {
				msgs = ParseDirectMessages(accountID, th.PeerUID, raw)
			}
			if err != nil || len(msgs) == 0 {
				if fbRaw, fbErr := client.QueryDirectMessages(ctx, th.PeerUID, "", pageCount); fbErr == nil {
					msgs = ParseDirectMessages(accountID, th.PeerUID, fbRaw)
					err = nil
				} else if err != nil {
					err = fbErr
				}
			}
		} else {
			raw, err = client.QueryDirectMessages(ctx, th.PeerUID, "", pageCount)
			if err == nil {
				msgs = ParseDirectMessages(accountID, th.PeerUID, raw)
			}
		}
		if err != nil {
			if log != nil {
				log.Warn("DM history sync failed", "peerUid", th.PeerUID, "err", err.Error())
			}
			continue
		}
		if _, err := store.SaveDirectMessages(ctx, accountID, th.PeerUID, msgs, time.Now().Unix()); err != nil && log != nil {
			log.Warn("DM history persist failed", "peerUid", th.PeerUID, "err", err.Error())
		}
	}
}
