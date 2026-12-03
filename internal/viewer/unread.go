package viewer

import (
	"database/sql"
	"errors"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/lib/pq"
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

func (s *Server) unreadMessages(r *request) (any, error) {
	a, g := r.PathValue("accountId"), r.PathValue("groupId")
	v := snapshot{owner: r.owner, account: a, group: g}
	offset := 0
	key := uuid.NewString()
	cursor := r.q.Get("cursor")
	absent := apiError{404, "GROUP_NOT_FOUND", "Group not found"}
	if cursor == "" {
		err := s.db.QueryRowContext(r.Context(), `select sample.ids,sample.total`+groupJoin+` cross join lateral
 (select coalesce(array_agg(message_id order by pos),array[]::text[]) ids,coalesce(max(n),0) total from(select m.message_id,row_number() over(order by `+orderMID+`) pos,count(*) over() n from messages m where `+unreadWhere+`) ranked where pos<=50000 or pos>n-50000) sample
 where a.owner_user_id=$1 and g.account_id=$2 and g.group_id=$3`, r.owner, a, g).Scan(pq.Array(&v.ids), &v.total)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, absent
		}
		if err != nil {
			return nil, err
		}
	} else {
		var n string
		key, n, _ = strings.Cut(cursor, ".")
		offset, _ = strconv.Atoi(n)
		var ok bool
		v, ok = s.unread.get(key)
		if !ok || v.owner != r.owner || v.account != a || v.group != g || offset >= len(v.ids) {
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
	rows, err := s.rows(r.Context(), `select m.message_id "messageId",m.message_time "messageTime",m.sender_uid "senderUid",coalesce(nullif(m.sender_name,''),u.screen_name) "senderName",m.message_kind "messageKind",m.is_recalled=1 recalled,left(m.content,4096) content,coalesce(length(m.content)>4096,false) "contentTruncated"`+messageFrom+` where a.owner_user_id=$1 and m.account_id=$2 and m.group_id=$3 and m.is_deleted=0 and m.message_id=any($4)`, r.owner, a, g, pq.Array(ids))
	if err != nil {
		return nil, err
	}
	by := map[string]object{}
	for _, row := range rows {
		by[txt(row["messageId"])] = row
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
