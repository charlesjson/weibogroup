package main

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	pb "weibogroup/rpc"
)

type dateScope struct{ mode, from, to string }

func dayRange(from, to string, z *time.Location) (*int64, *int64, *pb.SubmitReply) {
	var bounds [2]*int64
	for i, s := range []string{from, to} {
		if s == "" {
			continue
		}
		t, err := time.ParseInLocation(time.DateOnly, s, z)
		if err != nil || t.Year() < 1 {
			return nil, nil, reject(400, "INVALID_DATE", "from and to must be valid calendar dates in YYYY-MM-DD format")
		}
		if i == 1 {
			t = t.AddDate(0, 0, 1).Add(-time.Second)
		}
		v := t.Unix()
		bounds[i] = &v
	}
	if bounds[0] != nil && bounds[1] != nil && *bounds[0] > *bounds[1] {
		return nil, nil, reject(400, "INVALID_RANGE", "from must be earlier than or equal to to")
	}
	return bounds[0], bounds[1], nil
}

var explicitDate = regexp.MustCompile(`(?:^|[^0-9])([0-9]{4})[-./年]([0-9]{1,2})[-./月]([0-9]{1,2})日?`)
var relativeWindow = regexp.MustCompile(`(?:近|最近|过去|这|本)\s*([0-9]{1,2}|[一二两三四五六七八九十]{1,3})\s*[天日](内|前)?|([0-9]{1,2}|[一二两三四五六七八九十]{1,3})\s*[天日](内|前)`)
var ambiguous = regexp.MustCompile(`(?i)上周|本周|上个月|本月|今年|上次|那天|最近几天|最近一段时间|前几天|\blast\s+(?:week|month|year)\b`)
var groupWords = regexp.MustCompile(`群里面?|群内|群聊[里中内]|这个群|本群|当前群`)
var analysisWords = regexp.MustCompile(`分析|总结|归纳|梳理|整理|汇总|回顾|搜索|搜一下|查找|查一下|找找|看看`)

func numeral(s string) int {
	if n, e := strconv.Atoi(s); e == nil {
		return n
	}
	s = strings.ReplaceAll(s, "两", "二")
	val := func(x string) int {
		if x == "" {
			return 0
		}
		i := strings.Index("一二三四五六七八九", x)
		if i < 0 {
			return -100
		}
		return i/3 + 1
	}
	if l, r, ok := strings.Cut(s, "十"); ok {
		t := val(l)
		if l == "" {
			t = 1
		}
		return t*10 + val(r)
	}
	return val(s)
}
func questionRange(q, ref string, z *time.Location) dateScope {
	var days []string
	for _, m := range explicitDate.FindAllStringSubmatch(q, -1) {
		mo, _ := strconv.Atoi(m[2])
		d, _ := strconv.Atoi(m[3])
		s := m[1] + "-" + two(mo) + "-" + two(d)
		if _, e := time.Parse(time.DateOnly, s); e != nil {
			return dateScope{mode: "unsupported"}
		}
		days = append(days, s)
	}
	base, e := time.ParseInLocation(time.DateOnly, ref, z)
	add := func(delta int) {
		if e == nil {
			days = append(days, base.AddDate(0, 0, delta).Format(time.DateOnly))
		}
	}
	for s, n := range map[string]int{"前天": -2, "昨天": -1, "昨日": -1, "今天": 0, "今日": 0} {
		if strings.Contains(strings.ReplaceAll(q, "大前天", ""), s) {
			add(n)
		}
	}
	for _, m := range relativeWindow.FindAllStringSubmatch(q, -1) {
		n := numeral(first(m[1], m[3]))
		if n < 1 || n > 31 {
			return dateScope{mode: "model-resolved"}
		}
		if first(m[2], m[4]) == "前" {
			add(-n)
		} else {
			add(1 - n)
			add(0)
		}
	}
	if ambiguous.MatchString(q) {
		return dateScope{mode: "model-resolved"}
	}
	if len(days) > 0 {
		sort.Strings(days)
		return dateScope{"approved", days[0], days[len(days)-1]}
	}
	if groupWords.MatchString(q) && analysisWords.MatchString(q) {
		return dateScope{mode: "group-archive"}
	}
	return dateScope{mode: "model-resolved"}
}
func two(n int) string {
	if n < 10 {
		return "0" + strconv.Itoa(n)
	}
	return strconv.Itoa(n)
}

var summaryWords = regexp.MustCompile(`(?i)总结|汇总|概括|梳理|复盘|\b(?:summary|summari[sz]e)\b`)
var senderWords = regexp.MustCompile(`(?i)(?:用户|发送人|发言人|作者|sender|author|from)\s*[:：]?\s*[\p{L}\p{N}_.@-]+|@[\p{L}\p{N}_.-]+`)
var residue = regexp.MustCompile(`总结|汇总|概括|梳理|复盘|群内|群聊|发言|消息|记录|讨论|话题|主题|内容|事项|主要|核心|全部|所有|完整|覆盖|过去|最近|近|这|本|今天|今日|昨天|昨日|前天|前几天|上周|本周|上个月|本月|今年|请|帮我|告诉我|一下|的|和|与|并|(?:近|最近|过去|这|本)?\s*(?:\d{1,2}|[一二两三四五六七八九十]{1,3})\s*天(?:内|前)?`)

func reportQuestion(q string) bool {
	return summaryWords.MatchString(q) && !senderWords.MatchString(q) && residue.ReplaceAllString(strings.Join(strings.Fields(q), ""), "") == ""
}
