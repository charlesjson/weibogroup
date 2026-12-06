package collector

import (
	"net/url"
	"strconv"
	"time"

	"weibogroup/internal/weiboclient"
)

// ClampQueryMessagesCount normalizes request counts into [1, QueryMessagesMax].
func ClampQueryMessagesCount(count int, fallback int) int {
	if count <= 0 {
		if fallback <= 0 {
			fallback = 20
		}
		count = fallback
	}
	if count < 1 {
		return 1
	}
	if count > QueryMessagesMax {
		return QueryMessagesMax
	}
	return count
}

func stampURL(base string, params url.Values) string {
	params.Set("t", strconv.FormatInt(time.Now().UnixMilli(), 10))
	return base + "?" + params.Encode()
}

func QueryMessagesURL(groupID, maxMID string, count int) string {
	c := ClampQueryMessagesCount(count, 20)
	v := url.Values{
		"convert_emoji": {"1"},
		"query_sender":  {"1"},
		"count":         {strconv.Itoa(c)},
		"id":            {groupID},
		"max_mid":       {maxMID},
		"source":        {WeiboSource},
	}
	return stampURL("https://api.weibo.com/webim/groupchat/query_messages.json", v)
}

func QueryContactsURL(count int) string {
	if count <= 0 {
		count = 200
	}
	v := url.Values{
		"special_source":    {"3"},
		"add_virtual_user":  {"3,4"},
		"is_include_group":  {"0"},
		"need_back":         {"0,0"},
		"is_include_folder": {"1"},
		"count":             {strconv.Itoa(count)},
		"source":            {WeiboSource},
	}
	return stampURL("https://api.weibo.com/webim/2/direct_messages/contacts.json", v)
}

func QueryUnfollowedContactsURL(count int) string {
	c := clampPositiveRange(count, 1, 200, 100)
	v := url.Values{
		"count":  {strconv.Itoa(c)},
		"cursor": {"0"},
		"source": {WeiboSource},
	}
	return stampURL("https://api.weibo.com/webim/2/direct_messages/public/contacts.json", v)
}

func QueryDirectMessagesURL(uid, maxID string, count int) string {
	c := clampPositiveRange(count, 1, 100, 30)
	v := url.Values{
		"uid":           {uid},
		"count":         {strconv.Itoa(c)},
		"convert_emoji": {"1"},
		"source":        {WeiboSource},
	}
	if maxID != "" {
		v.Set("max_id", maxID)
	}
	return stampURL("https://api.weibo.com/webim/2/direct_messages/conversation.json", v)
}

func QueryUnfollowedDirectMessagesURL(uid, maxID string, count int) string {
	c := clampPositiveRange(count, 1, 100, 30)
	v := url.Values{
		"uid":           {uid},
		"count":         {strconv.Itoa(c)},
		"is_encoded":    {"0"},
		"decodetime":    {"1"},
		"convert_emoji": {"1"},
		"source":        {WeiboSource},
	}
	if maxID != "" {
		v.Set("max_id", maxID)
	}
	return stampURL("https://api.weibo.com/webim/2/direct_messages/public/conversation.json", v)
}

func clampPositiveRange(v, minVal, maxVal, fallback int) int {
	if v <= 0 {
		return fallback
	}
	if v < minVal {
		return minVal
	}
	if v > maxVal {
		return maxVal
	}
	return v
}

func QueryJoinGroupsURL() string {
	return stampURL("https://api.weibo.com/webim/groupchat/query_join_groups.json", url.Values{
		"source": {WeiboSource},
	})
}

func QueryGroupMembersURL(groupID string) string {
	v := url.Values{
		"is_pc":              {"1"},
		"query_member":       {"1"},
		"sort_by_jp":         {"1"},
		"query_member_count": {"5000"},
		"query_all_member":   {"1"},
		"id":                 {groupID},
		"source":             {WeiboSource},
	}
	return stampURL("https://api.weibo.com/webim/query_group.json", v)
}

func MetaQueryURL(fid string) string {
	v := url.Values{
		"source":   {WeiboSource},
		"fid":      {fid},
		"replace":  {"false"},
		"callback": {"weiboMeta"},
	}
	return "https://upload.api.weibo.com/2/mss/meta_query.json?" + v.Encode()
}

func ProfileInfoURL(uid string) string {
	return "https://weibo.com/ajax/profile/info?uid=" + url.QueryEscape(uid)
}

func ProfileDetailURL(uid string) string {
	return "https://weibo.com/ajax/profile/detail?uid=" + url.QueryEscape(uid)
}

func StatusShowURL(idOrBID string) string {
	return "https://weibo.com/ajax/statuses/show?id=" + url.QueryEscape(idOrBID)
}

func StatusLongTextURL(mid string) string {
	return "https://weibo.com/ajax/statuses/longtext?id=" + url.QueryEscape(mid)
}

func FileMSGetURL(fid string) string {
	return weiboclient.FileMSGetURL(fid)
}

// PostBID converts a decimal Weibo status MID into its compact base62 BID.
func PostBID(mid string) string {
	return weiboclient.PostBID(mid)
}

func bidMID(bid string) string {
	return weiboclient.BIDToMID(bid)
}
