package viewer

import (
	"errors"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"unicode/utf16"

	"github.com/dop251/goja"
	"gorm.io/gorm"

	"weibogroup/internal/models"
	"weibogroup/internal/pgnotify"
)

var gojaRegexPool = sync.Pool{
	New: func() any {
		return goja.New()
	},
}

func (s *Server) registerMonitor() {
	s.route("notification-targets", "GET", "/api/v1/notification-targets", s.monitor)
	for _, method := range []string{"GET", "POST"} {
		s.route("notification-rules", method, "/api/v1/monitor-rules", s.monitor)
	}
	for _, method := range []string{"GET", "PATCH", "DELETE"} {
		s.route("notification-rules", method, "/api/v1/monitor-rules/{id}", s.monitor)
	}
	for _, suffix := range []string{"hits", "push-jobs"} {
		s.route("notification-rules", "GET", "/api/v1/monitor-rules/{id}/"+suffix, s.monitor)
	}
}
func project(row object, keys string) object {
	out := object{}
	for _, key := range strings.Fields(keys) {
		out[key] = row[key]
	}
	return out
}
func monitorRule(row object) object {
	return project(row, "id platform name keywords matchType messageTypes sourceAccounts sourceGroups sourceSenderUids sourceSenderNames ingestSources enabled destinations createdAt updatedAt hitCount")
}
func monitorPage(r *request, key string, rows []object) object {
	limit, offset := r.num("limit", 20), r.num("offset", 0)
	more := len(rows) > limit
	var next any
	if more {
		rows = rows[:limit]
		if offset+limit <= 10000 {
			next = offset + limit
		}
	}
	return object{key: rows, "pagination": object{"truncated": more, "nextOffset": next}}
}

var monitorMissing = apiError{404, "RULE_NOT_FOUND", "Monitor rule not found"}

func (s *Server) getMonitor(r *request, id int) (object, error) {
	copy := *r
	copy.Request = r.Request.Clone(r.Context())
	copy.Method = "GET"
	copy.routeMethod = "GET"
	copy.URL.Path = "/api/admin/rules"
	copy.q = url.Values{"limit": {"1"}}
	copy.filterRuleID = id
	result, err := s.notifyRules(&copy)
	if err != nil {
		return nil, err
	}
	rows := result.(object)["rules"].([]object)
	if len(rows) == 0 {
		return nil, monitorMissing
	}
	return rows[0], nil
}
func validateMonitorRegexKeywords(keywords []string) error {
	vm := gojaRegexPool.Get().(*goja.Runtime)
	healthy := false
	defer func() {
		if healthy {
			vm.ClearInterrupt()
			gojaRegexPool.Put(vm)
		}
	}()
	regExpCtor := vm.Get("RegExp")
	if regExpCtor == nil || goja.IsUndefined(regExpCtor) {
		return apiError{500, "INTERNAL_ERROR", "RegExp constructor unavailable"}
	}
	for _, keyword := range keywords {
		if _, err := vm.New(regExpCtor, vm.ToValue(keyword), vm.ToValue("i")); err != nil {
			healthy = true
			return apiError{400, "INVALID_MONITOR_REGEX", "A keyword is not a valid regular expression"}
		}
	}
	healthy = true
	return nil
}

func monitorValidate(draft, current object) error {
	merged := object{}
	for k, v := range current {
		merged[k] = v
	}
	for k, v := range draft {
		merged[k] = v
	}
	keywords := splitNotifyList(merged["keywords"])
	if len(keywords)+len(splitNotifyList(merged["messageTypes"]))+len(splitNotifyList(merged["sourceSenderUids"]))+len(splitNotifyList(merged["sourceSenderNames"])) == 0 {
		return apiError{400, "INVALID_MONITOR_RULE", "关键词、消息类型与发送者过滤不能同时为空"}
	}
	if merged["matchType"] == "regex" {
		for _, keyword := range keywords {
			if len(utf16.Encode([]rune(keyword))) > 200 {
				return apiError{400, "INVALID_MONITOR_RULE", "正则规则不能超过 200 个字符"}
			}
		}
		if len(keywords) > 0 {
			if err := validateMonitorRegexKeywords(keywords); err != nil {
				return err
			}
		}
	}
	seen := map[any]bool{}
	if destinations, ok := draft["destinations"].([]any); ok {
		for _, v := range destinations {
			d := obj(v)
			if seen[d["targetId"]] {
				return apiError{400, "DUPLICATE_MONITOR_TARGET", "A target can appear only once in a rule"}
			}
			seen[d["targetId"]] = true
			p := obj(d["pushStrategy"])
			if (txt(p["silentFrom"]) != "") != (txt(p["silentTo"]) != "") {
				return apiError{400, "INVALID_MONITOR_POLICY", "silentFrom and silentTo must be supplied together"}
			}
		}
	}
	return nil
}
func (s *Server) monitor(r *request) (any, error) {
	id := 0
	if raw := r.PathValue("id"); raw != "" {
		n, err := strconv.ParseInt(raw, 10, 32)
		if err != nil || n < 1 {
			return nil, monitorMissing
		}
		id = int(n)
	}
	db := s.gdb(r.Context())
	if r.routeMethod == "GET" {
		requireRule := func() error {
			var exists int
			if err := db.Model(&models.MonitorRule{}).
				Select("1").
				Where("id = ? AND owner_user_id = ?", id, r.owner).
				Limit(1).
				Scan(&exists).Error; err != nil {
				return err
			}
			if exists == 0 {
				return monitorMissing
			}
			return nil
		}
		if strings.HasSuffix(r.URL.Path, "/hits") {
			if err := requireRule(); err != nil {
				return nil, err
			}
			q := db.Table("rule_hits AS h").
				Joins("JOIN monitor_rules AS m ON m.id = h.rule_id").
				Where("m.owner_user_id = ? AND h.rule_id = ?", r.owner, id).
				Select(`h.id, h.account_id AS "accountId", h.group_id AS "groupId", h.message_id AS "messageId", h.matched_keyword AS "matchedKeyword", h.message_time AS "messageTime", h.sender_uid AS "senderUid", h.sender_name AS "senderName", h.created_at AS "createdAt"`).
				Order("h.created_at DESC, h.id DESC").
				Limit(r.num("limit", 20) + 1).
				Offset(r.num("offset", 0))
			rows, err := gormRows(db, q)
			return monitorPage(r, "hits", rows), err
		}
		if strings.HasSuffix(r.URL.Path, "/push-jobs") {
			if err := requireRule(); err != nil {
				return nil, err
			}
			q := db.Model(&models.PushJob{}).
				Where("owner_user_id = ? AND rule_id = ?", r.owner, id).
				Select(`id, rule_id AS "ruleId", destination_id AS "destinationId", platform, channel_config_id AS "channelConfigId", target_chat AS "targetChat", status, attempts, created_at AS "createdAt", updated_at AS "updatedAt", sent_at AS "sentAt"`).
				Order("created_at DESC, id DESC").
				Limit(r.num("limit", 20) + 1).
				Offset(r.num("offset", 0))
			rows, err := gormRows(db, q)
			return monitorPage(r, "jobs", rows), err
		}
		if id > 0 {
			current, err := s.getMonitor(r, id)
			if err != nil {
				return nil, err
			}
			return object{"rule": monitorRule(current)}, nil
		}
		copy := *r
		copy.Request = r.Request.Clone(r.Context())
		copy.q = url.Values{}
		for k, vs := range r.q {
			copy.q[k] = append([]string{}, vs...)
		}
		copy.q.Set("limit", strconv.Itoa(r.num("limit", 20)+1))
		key := "rules"
		fn := s.notifyRules
		if r.URL.Path == "/api/v1/notification-targets" {
			key = "targets"
			fn = s.notifyTargets
		}
		result, err := fn(&copy)
		if err != nil {
			return nil, err
		}
		rows := result.(object)[key].([]object)
		for i, row := range rows {
			if key == "rules" {
				rows[i] = monitorRule(row)
			} else {
				rows[i] = project(row, "id platform channelConfigId chatId displayName username enabled")
			}
		}
		return monitorPage(r, key, rows), nil
	}
	if r.Method == "DELETE" {
		res := db.Where("id = ? AND owner_user_id = ?", id, r.owner).Delete(&models.MonitorRule{})
		if res.Error != nil {
			return nil, res.Error
		}
		if res.RowsAffected == 0 {
			return nil, monitorMissing
		}
		pgnotify.Notify(r.Context(), db, pgnotify.ChannelMonitorRules)
		return object{"ok": true}, nil
	}
	var current object
	if id > 0 {
		var err error
		current, err = s.getMonitor(r, id)
		if err != nil {
			return nil, err
		}
	}
	draft, message := normalizeRule(r.body, r.Method == "PATCH")
	if message != "" {
		return nil, apiError{400, "INVALID_MONITOR_RULE", message}
	}
	if err := monitorValidate(draft, current); err != nil {
		return nil, err
	}
	err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		var err error
		id, err = writeNotifyRule(r.Context(), tx, r.owner, id, draft, "api")
		return err
	})
	if errors.Is(err, errNotifyTarget) {
		err = apiError{400, "MONITOR_TARGET_SCOPE", "Target must belong to this owner and notification platform"}
	}
	if errors.Is(err, errNotifySource) {
		err = apiError{400, "MONITOR_ACCOUNT_SCOPE", "Source accounts must belong to this owner"}
	}
	if isNotFound(err) {
		err = monitorMissing
	}
	if err != nil {
		return nil, err
	}
	result, err := s.getMonitor(r, id)
	if r.Method == "POST" {
		r.status = 201
	}
	return object{"rule": monitorRule(result)}, err
}
