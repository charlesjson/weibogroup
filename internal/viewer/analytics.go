package viewer

import (
	"strings"
	"unicode/utf8"

	"weibogroup/internal/jsvalue"
)

func (s *Server) analytics(r *request) (any, error) {
	if strings.HasSuffix(r.URL.Path, "/stats") {
		rows, err := s.rows(r.Context(), `with owned as(select account_id from accounts where owner_user_id=$1)
   select (select count(*) from groups join owned using(account_id) where tracked=1) "trackedGroups",
   (select coalesce(sum(message_count),0) from group_message_counts join owned using(account_id)) "totalMessages",
   (select count(distinct p.uid) from group_members m join owned using(account_id) join user_profiles p on p.uid=m.uid) "scrapedUsers",
   (select count(*) from group_members join owned using(account_id)) "totalMembers"`, r.owner)
		if err != nil {
			return nil, err
		}
		return rows[0], nil
	}
	account, group := r.q.Get("accountId"), r.q.Get("groupId")
	keywordRoute := strings.HasSuffix(r.URL.Path, "/keyword-stats")
	if err := scope(account, group); err != nil {
		return nil, err
	}
	keyword := jsvalue.Trim(r.q.Get("keyword"))
	if keywordRoute && keyword == "" {
		return nil, apiError{400, "INVALID_KEYWORD", "keyword must contain at least one non-whitespace character"}
	}
	f, err := s.selection(r)
	if err != nil {
		return nil, err
	}
	if keywordRoute {
		pattern := f.args.add(like(keyword))
		term := ""
		if utf8.RuneCountInString(keyword) == 2 {
			term = f.args.add(keyword)
		}
		f.where += " and " + contentPredicate(keyword, pattern, term)
		return s.buckets(r, f)
	}
	limit, offset := r.num("limit", 100), r.num("offset", 0)
	var rows []object
	if f.from != nil || f.to != nil {
		rows, err = s.rows(r.Context(), `select m.sender_uid uid,coalesce(nullif(u.screen_name,''),max(nullif(m.sender_name,''))) "screenName",
  count(*) "msgCount",max(m.message_time) "lastMessageTime"`+messageFrom+" where "+f.where+
			" and m.is_system=0 and m.sender_uid<>'' group by m.sender_uid,u.screen_name order by count(*) desc,m.sender_uid limit "+f.args.add(limit+1)+" offset "+f.args.add(offset), f.args...)
	} else {
		rows, err = s.rows(r.Context(), `with ranked as (select st.sender_uid uid,sum(st.message_count) n,max(st.last_message_time) latest from user_message_stats st
  join accounts a using(account_id) where a.owner_user_id=$1 and st.account_id=$2 and ($3::text is null or st.group_id=$3)
  group by st.sender_uid order by n desc,uid limit $4 offset $5)
  select ranked.uid,coalesce(nullif(u.screen_name,''),(select max(nullif(m.sender_name,'')) from messages m where m.account_id=$2 and ($3 is null or m.group_id=$3) and m.sender_uid=ranked.uid and m.is_system=0 and m.is_deleted=0)) "screenName",
  ranked.n "msgCount",ranked.latest "lastMessageTime" from ranked left join users u on u.account_id=$2 and u.uid=ranked.uid order by ranked.n desc,ranked.uid`, r.owner, account, opt(group), limit+1, offset)
	}
	if err != nil {
		return nil, err
	}
	var next any
	if len(rows) > limit {
		rows = rows[:limit]
		next = offset + limit
	}
	return object{"users": rows, "nextOffset": next}, nil
}
