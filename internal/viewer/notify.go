package viewer

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"time"
	"unicode/utf16"

	"github.com/lib/pq"
	"weibogroup/internal/jsvalue"
)

func (s *Server) registerNotificationWrites() {
	s.registerMonitor()
	for _, resource := range []string{"targets", "rules"} {
		group := "notification-" + resource
		fn := s.notifyTargets
		if resource == "rules" {
			fn = s.notifyRules
		}
		for _, method := range []string{"GET", "POST"} {
			s.route(group, method, "/api/admin/"+resource, fn)
		}
		for _, method := range []string{"PATCH", "DELETE"} {
			s.route(group, method, "/api/admin/"+resource+"/{id}", fn)
		}
	}
	s.route("notification-targets", "POST", "/api/admin/targets/parse", s.parseNotifyTargets)
	s.route("notification-rules", "POST", "/api/admin/rules/batch", s.notifyRules)
	s.route("notification-rules", "POST", "/api/admin/rules/import", s.importNotifyRules)
	s.route("notification-rules", "GET", "/api/admin/rules/{id}/hits", s.notifyRules)
}
func camelObject(v object) object {
	out := object{}
	for k, value := range v {
		parts := strings.Split(k, "_")
		for i := 1; i < len(parts); i++ {
			if parts[i] != "" {
				parts[i] = strings.ToUpper(parts[i][:1]) + parts[i][1:]
			}
		}
		out[strings.Join(parts, "")] = value
	}
	return out
}
func camelObjects(rows []object) []object {
	for i, row := range rows {
		rows[i] = camelObject(row)
	}
	return rows
}
func notifyFailure(r *request, status int, message string) (any, error) {
	r.status = status
	return object{"ok": false, "error": message}, nil
}
func notifyFilter(r *request, column string, args *bindings) string {
	where := column + "owner_user_id=" + args.add(r.owner)
	if p := r.q.Get("platform"); p != "" {
		where += " and " + column + "platform=" + args.add(p)
	}
	if v := r.q.Get("enabled"); v != "" {
		n := 0
		if v == "1" || v == "true" {
			n = 1
		}
		where += " and " + column + "enabled=" + args.add(n)
	}
	return where
}
func optionalInt(v string) any {
	if v == "" {
		return nil
	}
	n, _ := strconv.Atoi(v)
	return n
}
func enabledInt(v any) int {
	if v == false {
		return 0
	}
	return 1
}
func defaultText(v any, fallback string) string {
	if t := txt(v); t != "" {
		return t
	}
	return fallback
}

func (s *Server) notifyTargets(r *request) (any, error) {
	if r.routeMethod == "GET" {
		args := bindings{}
		where := notifyFilter(r, "", &args)
		if c := r.q.Get("channelId"); c != "" {
			where += " and channel_config_id=" + args.add(c)
		}
		if q := jsvalue.Trim(r.q.Get("q")); q != "" {
			p := args.add("%" + q + "%")
			where += " and (chat_id ilike " + p + " or display_name ilike " + p + " or username ilike " + p + ")"
		}
		rows, err := s.rows(r.Context(), "select * from push_targets where "+where+" order by platform,channel_config_id,chat_id limit "+args.add(r.num("limit", 2147483647))+" offset "+args.add(r.num("offset", 0)), args...)
		return object{"targets": camelObjects(rows)}, err
	}
	if r.Method == "PATCH" || r.Method == "DELETE" {
		id := r.PathValue("id")
		var result sql.Result
		var err error
		if r.Method == "DELETE" {
			result, err = s.db.ExecContext(r.Context(), "delete from push_targets where id=$1 and owner_user_id=$2", id, r.owner)
		} else {
			args := bindings{id, r.owner}
			sets := []string{"updated_at=" + epoch}
			for key, col := range map[string]string{"chatId": "chat_id", "chatType": "chat_type", "displayName": "display_name", "username": "username", "source": "source", "enabled": "enabled"} {
				if v, ok := r.body[key]; ok {
					if key == "enabled" {
						v = enabledInt(v)
					}
					sets = append(sets, col+"="+args.add(v))
				}
			}
			result, err = s.db.ExecContext(r.Context(), "update push_targets set "+strings.Join(sets, ",")+" where id=$1 and owner_user_id=$2", args...)
		}
		if err != nil {
			return nil, err
		}
		n, _ := result.RowsAffected()
		if n == 0 {
			return nil, apiError{404, "TARGET_NOT_FOUND", "推送目标不存在"}
		}
		return object{"ok": true}, nil
	}
	platform := defaultText(r.body["platform"], "telegram")
	channel := r.body["channelConfigId"]
	if channel == nil {
		channel = r.body["channelId"]
	}
	table := "telegram_bots"
	if platform == "discord" {
		table = "discord_configs"
	}
	if platform == "telegram" && (txt(r.body["chatType"]) == "" || txt(r.body["displayName"]) == "") {
		if bot, e := row(r.Context(), s.db, "select * from telegram_bots where owner_user_id=$1 and id=$2", r.owner, channel); e == nil {
			metadata := telegramTargetMetadata(r.Context(), bot, txt(r.body["chatId"]))
			for key, value := range metadata {
				if txt(r.body[key]) == "" {
					r.body[key] = value
				}
			}
		}
	}
	var id int
	err := transaction(r.Context(), s.db, func(tx *sql.Tx) error {
		var own bool
		if err := tx.QueryRowContext(r.Context(), "select exists(select 1 from "+table+" where owner_user_id=$1 and id=$2)", r.owner, channel).Scan(&own); err != nil {
			return err
		}
		if !own {
			return errNotifyChannel
		}
		// Delivery is exclusively owned by the existing notification worker. This
		// transaction changes addressing and records the operator action only.
		err := tx.QueryRowContext(r.Context(), `insert into push_targets(owner_user_id,platform,channel_config_id,chat_id,chat_type,display_name,username,source,enabled,created_at,updated_at)
   values($1,$2,$3,$4,$5,$6,$7,$8,$9,`+epoch+`,`+epoch+`) on conflict(platform,channel_config_id,chat_id) do update set chat_type=coalesce(nullif(excluded.chat_type,''),push_targets.chat_type),display_name=coalesce(nullif(excluded.display_name,''),push_targets.display_name),username=coalesce(nullif(excluded.username,''),push_targets.username),source=case when push_targets.source='bot' then push_targets.source else excluded.source end,enabled=excluded.enabled,updated_at=`+epoch+` where push_targets.owner_user_id=$1 returning id`, r.owner, platform, channel, r.body["chatId"], txt(r.body["chatType"]), txt(r.body["displayName"]), txt(r.body["username"]), targetSource(r.body), enabledInt(r.body["enabled"])).Scan(&id)
		if err != nil {
			return err
		}
		_, err = tx.ExecContext(r.Context(), `insert into activity_logs(owner_user_id,kind,platform,channel_config_id,chat_id,action,created_at) values($1,'config',$2,$3,$4,'target.upsert',`+epoch+`)`, r.owner, platform, channel, r.body["chatId"])
		return err
	})
	if errors.Is(err, errNotifyChannel) {
		return notifyFailure(r, 404, "渠道不存在")
	}
	return object{"ok": true, "id": id}, err
}

var errNotifyChannel = errors.New("notification channel missing")
var errNotifyTarget = errors.New("推送目标不属于指定的平台和渠道")
var errNotifySource = errors.New("来源微博账户不属于当前用户")

func targetSource(body object) string {
	if value, ok := body["source"]; ok {
		return txt(value)
	}
	return "manual"
}
func notifyString(value any) string {
	switch v := value.(type) {
	case nil:
		return "null"
	case string:
		return v
	case float64, bool:
		return string(jsonBytes(v))
	case object:
		return "[object Object]"
	case []any:
		parts := make([]string, len(v))
		for i, item := range v {
			if item != nil {
				parts[i] = notifyString(item)
			}
		}
		return strings.Join(parts, ",")
	}
	return fmt.Sprint(value)
}
func nullableNotifyString(value any) string {
	if value == nil {
		return ""
	}
	return notifyString(value)
}

func splitNotifyList(v any) []string {
	values := []any{}
	switch x := v.(type) {
	case []any:
		values = x
	case []string:
		for _, s := range x {
			values = append(values, s)
		}
	case string:
		for _, s := range strings.FieldsFunc(x, func(r rune) bool { return r == '\n' || r == ',' }) {
			values = append(values, s)
		}
	}
	out := []string{}
	for _, v := range values {
		if s := jsvalue.Trim(notifyString(v)); s != "" {
			out = append(out, s)
		}
	}
	return out
}

var ingestSources = map[string]bool{"realtime": true, "latest-poll": true, "startup": true, "catchup": true, "backfill": true, "manual-history": true, "viewer-sync": true, "viewer-older": true}

func normalizeRule(raw object, patch bool) (object, string) {
	out := object{}
	for k, v := range raw {
		out[k] = v
	}
	if _, exists := raw["name"]; !patch || exists {
		out["name"] = jsvalue.Trim(nullableNotifyString(raw["name"]))
	}
	for _, key := range []string{"keywords", "sourceAccounts", "sourceGroups", "sourceSenderUids", "sourceSenderNames"} {
		if _, exists := raw[key]; !patch || exists {
			out[key] = splitNotifyList(raw[key])
		}
	}
	match := "contains"
	message := ""
	if value, exists := raw["matchType"]; exists && value != nil && value != "" {
		text, ok := value.(string)
		if ok && (text == "contains" || text == "exact" || text == "regex") {
			match = text
		} else {
			message = "matchType 只能是 contains / exact / regex"
		}
	}
	if !patch {
		out["matchType"] = match
	}
	if message == "" && match == "regex" {
		for _, keyword := range splitNotifyList(out["keywords"]) {
			if len(utf16.Encode([]rune(keyword))) > 200 {
				message = "正则规则不能超过 200 个字符"
				break
			}
		}
	}
	if message == "" && !patch && len(splitNotifyList(out["keywords"]))+len(splitNotifyList(out["sourceSenderUids"]))+len(splitNotifyList(out["sourceSenderNames"])) == 0 {
		message = "关键词与发送者过滤不能同时为空"
	}
	if _, exists := raw["ingestSources"]; !patch || exists {
		sources := []string{"realtime", "latest-poll"}
		if patch {
			sources = []string{}
		}
		if values, ok := raw["ingestSources"].([]any); ok {
			sources = []string{}
			seen := map[string]bool{}
			for _, v := range values {
				source := notifyString(v)
				if ingestSources[source] && !seen[source] {
					sources = append(sources, source)
					seen[source] = true
				}
			}
		}
		out["ingestSources"] = sources
		if message == "" && len(sources) == 0 {
			message = "至少需要选择一个消息来源"
		}
	}
	if !patch {
		out["template"] = nullableNotifyString(raw["template"])
		switch raw["pushStrategy"].(type) {
		case object, []any:
			out["pushStrategy"] = raw["pushStrategy"]
		default:
			out["pushStrategy"] = object{}
		}
		out["enabled"] = raw["enabled"] != false && raw["enabled"] != float64(0) && raw["enabled"] != "0"
	}
	return out, message
}

func (s *Server) notifyRules(r *request) (any, error) {
	if r.routeMethod == "GET" && strings.HasSuffix(r.URL.Path, "/hits") {
		rows, err := s.rows(r.Context(), `select h.id,h.account_id,h.group_id,h.message_id,h.matched_keyword,h.message_time,h.sender_uid,h.sender_name,h.created_at from rule_hits h join monitor_rules r on r.id=h.rule_id where r.owner_user_id=$1 and h.rule_id=$2 order by h.created_at desc,h.id desc limit $3`, r.owner, r.PathValue("id"), r.num("limit", 20))
		id, _ := strconv.Atoi(r.PathValue("id"))
		return object{"hits": camelObjects(rows), "ruleId": id}, err
	}
	if r.routeMethod == "GET" {
		args := bindings{}
		where := notifyFilter(r, "r.", &args)
		if r.filterRuleID > 0 {
			where += " and r.id=" + args.add(r.filterRuleID)
		}
		if c := r.q.Get("channelId"); c != "" {
			where += " and exists(select 1 from monitor_rule_destinations d join push_targets t on t.id=d.target_id where d.rule_id=r.id and t.channel_config_id=" + args.add(c) + ")"
		}
		if c := r.q.Get("targetId"); c != "" {
			where += " and exists(select 1 from monitor_rule_destinations d where d.rule_id=r.id and d.target_id=" + args.add(c) + ")"
		}
		if q := jsvalue.Trim(r.q.Get("q")); q != "" {
			p := args.add("%" + q + "%")
			where += " and (r.name ilike " + p + " or r.keywords::text ilike " + p + " or exists(select 1 from monitor_rule_destinations d join push_targets t on t.id=d.target_id where d.rule_id=r.id and t.chat_id ilike " + p + "))"
		}
		rows, err := s.rows(r.Context(), `select r.*,(select count(*) from rule_hits h where h.rule_id=r.id) hit_count,coalesce((select jsonb_agg(x order by "channelConfigId","targetChat",id) from(select d.id,d.target_id "targetId",d.platform,t.channel_config_id "channelConfigId",t.chat_id "targetChat",t.enabled "targetEnabled",d.enabled,d.template,d.push_strategy "pushStrategy" from monitor_rule_destinations d join push_targets t on t.id=d.target_id where d.rule_id=r.id)x),'[]'::jsonb) destinations from monitor_rules r where `+where+" order by r.created_at desc,r.id desc limit "+args.add(r.num("limit", 200))+" offset "+args.add(r.num("offset", 0)), args...)
		return object{"rules": camelObjects(rows)}, err
	}
	if strings.HasSuffix(r.URL.Path, "/batch") {
		ids, _ := r.body["ids"].([]any)
		for _, id := range ids {
			copy := *r
			req := r.Request.Clone(r.Context())
			copy.Request = req
			copy.SetPathValue("id", fmt.Sprint(id))
			switch r.body["action"] {
			case "delete":
				copy.Method = "DELETE"
			case "enable":
				copy.Method = "PATCH"
				copy.body = object{"enabled": true}
			case "disable":
				copy.Method = "PATCH"
				copy.body = object{"enabled": false}
			default:
				continue
			}
			u := *r.URL
			u.Path = "/api/admin/rules/" + fmt.Sprint(id)
			copy.URL = &u
			if _, err := s.notifyRules(&copy); err != nil {
				var ae apiError
				if !errors.As(err, &ae) || ae.status != 404 {
					return nil, err
				}
			}
		}
		return object{"ok": true}, nil
	}
	if r.Method == "DELETE" {
		res, err := s.db.ExecContext(r.Context(), "delete from monitor_rules where id=$1 and owner_user_id=$2", r.PathValue("id"), r.owner)
		if err != nil {
			return nil, err
		}
		n, _ := res.RowsAffected()
		if n == 0 {
			return nil, apiError{404, "RULE_NOT_FOUND", "监控规则不存在"}
		}
		return object{"ok": true}, nil
	}
	patch := r.Method == "PATCH"
	draft, message := normalizeRule(r.body, patch)
	if message != "" {
		return notifyFailure(r, 400, message)
	}
	id, _ := strconv.Atoi(r.PathValue("id"))
	err := transaction(r.Context(), s.db, func(tx *sql.Tx) error {
		var err error
		id, err = writeNotifyRule(r.Context(), tx, r.owner, id, draft)
		return err
	})
	if errors.Is(err, errNotifyTarget) || errors.Is(err, errNotifySource) {
		return notifyFailure(r, 400, err.Error())
	}
	if errors.Is(err, sql.ErrNoRows) {
		return nil, apiError{404, "RULE_NOT_FOUND", "监控规则不存在"}
	}
	result := object{"ok": true}
	if !patch {
		result["id"] = id
	}
	return result, err
}
func writeNotifyRule(ctx context.Context, tx *sql.Tx, owner string, id int, draft object, origin ...string) (int, error) {
	patch := id != 0
	platform := defaultText(draft["platform"], "telegram")
	if patch {
		current, err := row(ctx, tx, "select platform,keywords,source_sender_uids,source_sender_names from monitor_rules where id=$1 and owner_user_id=$2 for update", id, owner)
		if err != nil {
			return 0, err
		}
		platform = txt(current["platform"])
		if draft["keywords"] != nil || draft["sourceSenderUids"] != nil || draft["sourceSenderNames"] != nil {
			n := 0
			for key, col := range map[string]string{"keywords": "keywords", "sourceSenderUids": "source_sender_uids", "sourceSenderNames": "source_sender_names"} {
				v, ok := draft[key]
				if !ok {
					v = current[col]
				}
				n += len(splitNotifyList(v))
			}
			if n == 0 {
				return 0, errors.New("关键词与发送者过滤不能同时为空")
			}
		}
	}
	if accounts := splitNotifyList(draft["sourceAccounts"]); len(accounts) > 0 {
		var n int
		if err := tx.QueryRowContext(ctx, "select count(distinct account_id) from accounts where owner_user_id=$1 and account_id=any($2)", owner, pq.Array(accounts)).Scan(&n); err != nil {
			return 0, err
		}
		unique := map[string]bool{}
		for _, a := range accounts {
			unique[a] = true
		}
		if n != len(unique) {
			return 0, errNotifySource
		}
	}
	replace := !patch || draft["destinations"] != nil || draft["targetIds"] != nil || draft["targetId"] != nil
	destinations := []object{}
	ids := []int{}
	if replace {
		if entries, ok := draft["destinations"].([]any); ok {
			for _, v := range entries {
				entry, _ := v.(map[string]any)
				destinations = append(destinations, entry)
			}
		} else if targets, ok := draft["targetIds"].([]any); ok {
			for _, v := range targets {
				destinations = append(destinations, object{"targetId": v})
			}
		} else if draft["targetId"] != nil {
			destinations = append(destinations, object{"targetId": draft["targetId"]})
		}
		if len(destinations) == 0 {
			return 0, errors.New("at least one notification destination is required")
		}
		by := map[int]int{}
		dedup := []object{}
		for _, d := range destinations {
			n, ok := number(d["targetId"])
			if !ok || n <= 0 || n != float64(int(n)) {
				return 0, errors.New("targetId must be a positive integer")
			}
			target := int(n)
			var owned bool
			channel := draft["channelConfigId"]
			if channel == nil {
				channel = draft["channelId"]
			}
			if patch {
				channel = nil
			}
			if err := tx.QueryRowContext(ctx, `select exists(select 1 from push_targets where id=$1 and owner_user_id=$2 and platform=$3 and ($4::int is null or channel_config_id=$4))`, target, owner, platform, channel).Scan(&owned); err != nil {
				return 0, err
			}
			if !owned {
				return 0, errNotifyTarget
			}
			if i, ok := by[target]; ok {
				dedup[i] = d
			} else {
				by[target] = len(dedup)
				dedup = append(dedup, d)
				ids = append(ids, target)
			}
		}
		destinations = dedup
	}
	columns := []string{"name", "keywords", "match_type", "source_accounts", "source_groups", "source_sender_uids", "source_sender_names", "ingest_sources", "enabled"}
	keys := []string{"name", "keywords", "matchType", "sourceAccounts", "sourceGroups", "sourceSenderUids", "sourceSenderNames", "ingestSources", "enabled"}
	args := bindings{owner, platform}
	sets := []string{}
	for i, k := range keys {
		if value, ok := draft[k]; ok {
			if k == "enabled" {
				value = enabledInt(value)
			}
			if strings.Contains(columns[i], "source_") || k == "keywords" || k == "ingestSources" {
				sets = append(sets, columns[i]+"="+args.add(string(jsonBytes(value)))+"::jsonb")
			} else {
				sets = append(sets, columns[i]+"="+args.add(value))
			}
		}
	}
	if !patch {
		createdBy := "'admin'"
		if len(origin) == 1 && origin[0] == "api" {
			createdBy = "'api'"
		}
		names, values := []string{"owner_user_id", "platform", "created_by", "created_at", "updated_at"}, []string{"$1", "$2", createdBy, epoch, epoch}
		for _, set := range sets {
			k, v, _ := strings.Cut(set, "=")
			names = append(names, k)
			values = append(values, v)
		}
		if err := tx.QueryRowContext(ctx, "insert into monitor_rules("+strings.Join(names, ",")+") values("+strings.Join(values, ",")+") returning id", args...).Scan(&id); err != nil {
			return 0, err
		}
	} else {
		sets = append(sets, "updated_at="+epoch)
		if _, err := tx.ExecContext(ctx, "update monitor_rules set "+strings.Join(sets, ",")+" where owner_user_id=$1 and platform=$2 and id="+args.add(id), args...); err != nil {
			return 0, err
		}
	}
	if replace {
		if _, err := tx.ExecContext(ctx, "delete from monitor_rule_destinations where rule_id=$1 and not(target_id=any($2))", id, pq.Array(ids)); err != nil {
			return 0, err
		}
		for _, d := range destinations {
			template, hasTemplate := d["template"]
			if !hasTemplate {
				template, hasTemplate = draft["template"]
			}
			strategy, hasStrategy := d["pushStrategy"]
			if !hasStrategy {
				strategy, hasStrategy = draft["pushStrategy"]
			}
			enabled, hasEnabled := d["enabled"]
			if strategy == nil {
				strategy = object{}
			}
			if template == nil {
				template = ""
			}
			if _, err := tx.ExecContext(ctx, `insert into monitor_rule_destinations(owner_user_id,platform,rule_id,target_id,template,push_strategy,enabled,created_at,updated_at) values($1,$2,$3,$4,$5,$6::jsonb,$7,`+epoch+`,`+epoch+`) on conflict(rule_id,target_id) do update set template=case when $8 then excluded.template else monitor_rule_destinations.template end,push_strategy=case when $9 then excluded.push_strategy else monitor_rule_destinations.push_strategy end,enabled=case when $10 then excluded.enabled else monitor_rule_destinations.enabled end,updated_at=`+epoch, owner, platform, id, d["targetId"], template, string(jsonBytes(strategy)), enabledInt(enabled), hasTemplate, hasStrategy, hasEnabled); err != nil {
				return 0, err
			}
		}
	} else if draft["template"] != nil || draft["pushStrategy"] != nil {
		args := bindings{id}
		sets := []string{"updated_at=" + epoch}
		if v, ok := draft["template"]; ok {
			sets = append(sets, "template="+args.add(v))
		}
		if v, ok := draft["pushStrategy"]; ok {
			sets = append(sets, "push_strategy="+args.add(string(jsonBytes(v)))+"::jsonb")
		}
		if _, err := tx.ExecContext(ctx, "update monitor_rule_destinations set "+strings.Join(sets, ",")+" where rule_id=$1", args...); err != nil {
			return 0, err
		}
	}
	return id, nil
}

func telegramTargetMetadata(parent context.Context, bot object, chat string) object {
	ctx, cancel := context.WithTimeout(parent, 10*time.Second)
	defer cancel()
	transport := http.DefaultTransport.(*http.Transport).Clone()
	defer transport.CloseIdleConnections()
	if host := txt(bot["proxy_host"]); host != "" && txt(bot["proxy_type"]) != "none" {
		scheme := defaultText(bot["proxy_type"], "http")
		proxy, e := url.Parse(scheme + "://" + host + ":" + fmt.Sprint(bot["proxy_port"]))
		if e != nil {
			return nil
		}
		if user := txt(bot["proxy_username"]); user != "" {
			proxy.User = url.UserPassword(user, txt(bot["proxy_password"]))
		}
		transport.Proxy = http.ProxyURL(proxy)
	}
	endpoint := strings.TrimRight(defaultText(bot["api_root"], "https://api.telegram.org"), "/") + "/bot" + txt(bot["bot_token"]) + "/getChat"
	req, e := http.NewRequestWithContext(ctx, "POST", endpoint, strings.NewReader(string(jsonBytes(object{"chat_id": chat}))))
	if e != nil {
		return nil
	}
	req.Header.Set("Content-Type", "application/json")
	res, e := (&http.Client{Transport: transport, Timeout: 10 * time.Second}).Do(req)
	if e != nil {
		return nil
	}
	defer res.Body.Close()
	data, e := io.ReadAll(io.LimitReader(res.Body, 1024*1024))
	if e != nil {
		return nil
	}
	var response object
	if json.Unmarshal(data, &response) != nil || response["ok"] != true {
		return nil
	}
	result, _ := response["result"].(map[string]any)
	display := txt(result["title"])
	if display == "" {
		display = strings.TrimSpace(txt(result["first_name"]) + " " + txt(result["last_name"]))
	}
	if display == "" {
		display = txt(result["username"])
	}
	return object{"chatType": txt(result["type"]), "displayName": display, "username": txt(result["username"])}
}
