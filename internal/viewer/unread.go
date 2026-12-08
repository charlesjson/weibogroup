package viewer

import (
	"database/sql"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"gorm.io/gorm"

	"weibogroup/internal/models"
)

type snapshot struct {
	owner, account, group string
	ids                   []string
	total                 int
	at                    time.Time
}

type unreadCache struct {
	mu    sync.Mutex
	items map[string]snapshot
	size  int
}

func (c *unreadCache) get(k string) (snapshot, bool) {
	c.mu.Lock()
	defer c.mu.Unlock()
	v, ok := c.items[k]
	if !ok {
		return v, false
	}
	if time.Since(v.at) > 10*time.Minute {
		delete(c.items, k)
		c.size -= len(v.ids)
		return v, false
	}
	v.at = time.Now()
	c.items[k] = v
	return v, true
}

func (c *unreadCache) put(k string, v snapshot) {
	c.mu.Lock()
	defer c.mu.Unlock()
	if c.items == nil {
		c.items = map[string]snapshot{}
	}
	for len(c.items) >= 128 || c.size+len(v.ids) > 200000 {
		var oldest string
		for key, item := range c.items {
			if oldest == "" || item.at.Before(c.items[oldest].at) {
				oldest = key
			}
		}
		c.size -= len(c.items[oldest].ids)
		delete(c.items, oldest)
	}
	v.at = time.Now()
	c.items[k] = v
	c.size += len(v.ids)
}

func (c *unreadCache) invalidateOwner(owner string) {
	c.mu.Lock()
	defer c.mu.Unlock()
	for k, item := range c.items {
		if item.owner == owner {
			c.size -= len(item.ids)
			delete(c.items, k)
		}
	}
}

func (s *Server) unreadMessages(r *request) (any, error) {
	ctx := r.Context()
	a, g := r.PathValue("accountId"), r.PathValue("groupId")
	v := snapshot{owner: r.owner, account: a, group: g}
	offset := 0
	key := uuid.NewString()
	cursor := r.q.Get("cursor")
	absent := apiError{404, "GROUP_NOT_FOUND", "Group not found"}
	filterCfg := s.loadMessageFilterConfig(ctx, r.owner)
	if cursor == "" {
		db := s.gdb(ctx)
		var groupMissing bool
		err := db.Transaction(func(tx *gorm.DB) error {
			var meta struct {
				ReadMessageID   *string `gorm:"column:read_message_id"`
				ReadMessageTime *int64  `gorm:"column:read_message_time"`
			}
			err := tx.Table("groups AS g").
				Joins("JOIN accounts AS a ON a.account_id = g.account_id").
				Joins("LEFT JOIN group_read_positions AS rp ON rp.owner_user_id = a.owner_user_id AND rp.account_id = g.account_id AND rp.group_id = g.group_id").
				Where("a.owner_user_id = ? AND g.account_id = ? AND g.group_id = ?", r.owner, a, g).
				Select("rp.message_id AS read_message_id, rp.message_time AS read_message_time").
				Take(&meta).Error
			if isNotFound(err) {
				groupMissing = true
				return nil
			}
			if err != nil {
				return err
			}
			baseUnread := func() *gorm.DB {
				q := tx.Table("messages AS m").
					Where("m.account_id = ? AND m.group_id = ? AND m.is_deleted = 0", a, g)
				q = applyMessageFilterToGorm(q, filterCfg, "m")
				if meta.ReadMessageID != nil {
					rpTime := int64(0)
					if meta.ReadMessageTime != nil {
						rpTime = *meta.ReadMessageTime
					}
					rpID := *meta.ReadMessageID
					q = q.Where("COALESCE(m.message_time, 0) >= ? AND (COALESCE(m.message_time, 0), "+models.MessageIDOrder+", m.message_id) > (?, ?, ?)", rpTime, rpTime, models.MessageIDOrderKey(rpID), rpID)
				}
				return q
			}
			var head []string
			if err := baseUnread().Order(messageOrderExpr("m.")).Limit(50001).Pluck("m.message_id", &head).Error; err != nil {
				return err
			}
			if len(head) <= 50000 {
				v.ids = head
				v.total = len(head)
				return nil
			}
			var total int64
			if err := baseUnread().Count(&total).Error; err != nil {
				return err
			}
			v.total = int(total)
			head = head[:50000]
			tailLimit := min(50000, v.total-50000)
			if tailLimit > 0 {
				var tail []string
				if err := baseUnread().Order(messageOrderDescExpr("m.")).Limit(tailLimit).Pluck("m.message_id", &tail).Error; err != nil {
					return err
				}
				slices.Reverse(tail)
				v.ids = append(head, tail...)
			} else {
				v.ids = head
			}
			return nil
		}, &sql.TxOptions{Isolation: sql.LevelRepeatableRead, ReadOnly: true})
		if err != nil {
			return nil, err
		}
		if groupMissing {
			return nil, absent
		}
	} else {
		var n string
		key, n, _ = strings.Cut(cursor, ".")
		var convErr error
		offset, convErr = strconv.Atoi(n)
		var ok bool
		v, ok = s.unread.get(key)
		if convErr != nil || offset < 0 || !ok || v.owner != r.owner || v.account != a || v.group != g || offset >= len(v.ids) {
			return nil, apiError{409, "UNREAD_CURSOR_STALE", "Restart without a cursor"}
		}
		exists, err := s.hasGroup(r, a, g)
		if err != nil {
			return nil, err
		}
		if !exists {
			return nil, absent
		}
	}
	ids := v.ids[offset:min(len(v.ids), offset+r.num("limit", 10))]
	by := map[string]object{}
	if len(ids) > 0 {
		type unreadRow struct {
			MessageID        string  `gorm:"column:message_id"`
			MessageTime      *int64  `gorm:"column:message_time"`
			SenderUID        *string `gorm:"column:sender_uid"`
			SenderName       *string `gorm:"column:sender_name"`
			MessageKind      string  `gorm:"column:message_kind"`
			Recalled         bool    `gorm:"column:recalled"`
			Content          *string `gorm:"column:content"`
			ContentTruncated bool    `gorm:"column:content_truncated"`
		}
		var rows []unreadRow
		err := s.gdb(ctx).Table("messages AS m").
			Joins("JOIN accounts AS a ON a.account_id = m.account_id").
			Joins("LEFT JOIN users AS u ON u.account_id = m.account_id AND u.uid = m.sender_uid").
			Where("a.owner_user_id = ? AND m.account_id = ? AND m.group_id = ? AND m.is_deleted = 0 AND m.message_id IN ?", r.owner, a, g, ids).
			Select(`m.message_id, m.message_time, m.sender_uid, COALESCE(NULLIF(m.sender_name, ''), u.screen_name) AS sender_name, m.message_kind, m.is_recalled = 1 AS recalled, LEFT(m.content, 4096) AS content, COALESCE(LENGTH(m.content) > 4096, false) AS content_truncated`).
			Scan(&rows).Error
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			by[row.MessageID] = object{
				"messageId":        row.MessageID,
				"messageTime":      row.MessageTime,
				"senderUid":        row.SenderUID,
				"senderName":       row.SenderName,
				"messageKind":      row.MessageKind,
				"recalled":         row.Recalled,
				"content":          row.Content,
				"contentTruncated": row.ContentTruncated,
			}
		}
	}
	found := []object{}
	missing := []string{}
	bytes := 0
	for _, id := range ids {
		if m := by[id]; m != nil {
			m["citationUrl"] = s.cfg.PublicBaseURL + "?" + "accountId=" + formValue(a) + "&groupId=" + formValue(g) + "&messageId=" + formValue(id)
			size := len(jsonBytes(m))
			if len(found) > 0 && bytes+size > 20000 {
				break
			}
			bytes += size
			found = append(found, m)
		} else {
			missing = append(missing, id)
		}
		offset++
	}
	var next, through any
	if len(v.ids) > 0 {
		through = v.ids[len(v.ids)-1]
	}
	if offset < len(v.ids) {
		next = key + "." + strconv.Itoa(offset)
		if cursor == "" {
			s.unread.put(key, v)
		}
	}
	return object{"messages": found, "missingMessageIds": missing, "unreadCount": v.total, "sampled": v.total > len(v.ids), "throughMessageId": through, "nextCursor": next}, nil
}
