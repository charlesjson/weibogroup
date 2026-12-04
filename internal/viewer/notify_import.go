package viewer

import (
	"database/sql"
	"errors"
	"regexp"
	"strings"
)

func (s *Server) importNotifyRules(r *request) (any, error) {
	inputs, _ := r.body["rows"].([]any)
	results := []object{}
	for i, input := range inputs {
		raw, _ := input.(map[string]any)
		draft, message := normalizeRule(raw, false)
		channel := raw["channelConfigId"]
		if channel == nil {
			channel = raw["channelId"]
		}
		n, _ := number(channel)
		platform := defaultText(raw["platform"], "telegram")
		chat := strings.TrimSpace(txt(raw["chatId"]))
		tid, _ := number(raw["targetId"])
		draft["index"], draft["ok"], draft["platform"], draft["channelConfigId"], draft["chatId"] = i, false, platform, n, chat
		if tid > 0 {
			draft["targetId"] = tid
		}
		fields := map[string]bool{}
		for _, key := range []string{"index", "ok", "platform", "channelConfigId", "chatId", "targetId", "name", "keywords", "matchType", "sourceAccounts", "sourceGroups", "sourceSenderUids", "sourceSenderNames", "ingestSources", "template", "pushStrategy", "enabled"} {
			fields[key] = true
		}
		for key := range draft {
			if !fields[key] {
				delete(draft, key)
			}
		}
		if draft["matchType"] != "contains" && draft["matchType"] != "exact" && draft["matchType"] != "regex" {
			draft["matchType"] = "contains"
		}
		switch {
		case platform != "telegram" && platform != "discord":
			message = "不支持的平台"
		case n <= 0 || n != float64(int(n)):
			message = "缺少 channelConfigId"
		case tid == 0 && chat == "":
			message = "缺少 targetId 或 chatId"
		case len(splitNotifyList(draft["keywords"])) == 0:
			message = "至少需要一个关键词"
		}
		if message == "" {
			target, err := row(r.Context(), s.db, `select id,platform,channel_config_id from push_targets where owner_user_id=$1 and case when $2::int>0 then id=$2 else platform=$3 and channel_config_id=$4 and chat_id=$5 end order by platform,channel_config_id,chat_id limit 1`, r.owner, int(tid), platform, int(n), chat)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				return nil, err
			}
			if errors.Is(err, sql.ErrNoRows) || target["platform"] != platform || target["channel_config_id"] != n {
				if tid > 0 {
					message = "推送目标不属于指定的平台和渠道"
				} else {
					message = "未找到匹配的推送目标"
				}
			} else {
				draft["targetId"] = target["id"]
			}
		}
		if message == "" {
			for _, account := range splitNotifyList(draft["sourceAccounts"]) {
				var owned bool
				if err := s.db.QueryRowContext(r.Context(), "select exists(select 1 from accounts where owner_user_id=$1 and account_id=$2)", r.owner, account).Scan(&owned); err != nil {
					return nil, err
				}
				if !owned {
					message = "来源账号不属于当前用户"
					break
				}
			}
		}
		draft["ok"] = message == ""
		if message != "" {
			draft["error"] = message
		}
		results = append(results, draft)
	}
	apply := r.body["apply"] == true
	if apply {
		for _, result := range results {
			if result["ok"] != true || result["targetId"] == nil {
				r.status = 400
				return object{"ok": false, "error": "导入预检失败", "results": results}, nil
			}
		}
		err := transaction(r.Context(), s.db, func(tx *sql.Tx) error {
			for _, draft := range results {
				if _, err := writeNotifyRule(r.Context(), tx, r.owner, 0, draft); err != nil {
					return err
				}
			}
			return nil
		})
		if errors.Is(err, errNotifyTarget) || errors.Is(err, errNotifySource) {
			return notifyFailure(r, 400, err.Error())
		}
		if err != nil {
			return nil, err
		}
	}
	return object{"ok": true, "applied": apply, "results": results}, nil
}

var discordTargetLink = regexp.MustCompile(`(?i)^https?://(?:ptb\.|canary\.)?discord(?:app)?\.com/channels/([^/]+)/([^/?#\s]+)`)
var discordTargetID = regexp.MustCompile(`^\d{15,25}$`)
var telegramTargetLink = regexp.MustCompile(`(?i)(?:https?://)?(?:t(?:elegram)?\.me)/(\S+)`)
var telegramTargetName = regexp.MustCompile(`@([A-Za-z][A-Za-z0-9_]{4,31})`)
var telegramTargetID = regexp.MustCompile(`^-?\d+$`)
var telegramEmbeddedID = regexp.MustCompile(`-?\d{6,}`)

func (s *Server) parseNotifyTargets(r *request) (any, error) {
	discord := r.body["platform"] == "discord"
	items := []object{}
	targets := []string{}
	seen := map[string]bool{}
	for _, raw := range splitNotifyList(r.body["lines"]) {
		item := object{"raw": raw}
		chat := ""
		if discord {
			item["chatId"], item["ok"] = raw, false
			if match := discordTargetLink.FindStringSubmatch(raw); len(match) > 0 {
				chat = match[2]
				if match[1] != "@me" {
					item["guildId"] = match[1]
				}
			} else if discordTargetID.MatchString(raw) {
				chat = raw
			}
			if chat != "" {
				item["chatId"], item["ok"] = chat, true
			} else {
				item["warning"] = "无法识别 Discord channel/user id 或频道链接"
			}
		} else {
			item["chatId"], item["kind"] = nil, "unknown"
			if match := telegramTargetLink.FindStringSubmatch(raw); len(match) > 0 {
				path := strings.TrimRight(match[1], ")] >\"'.,;")
				first := strings.FieldsFunc(path, func(r rune) bool { return r == '/' || r == '?' || r == '#' })
				if len(first) > 0 {
					if strings.HasPrefix(first[0], "+") || strings.EqualFold(first[0], "joinchat") {
						item["kind"], item["warning"] = "invite", "邀请链接不能作为推送目标：先把 Bot 加入该群/频道，再用其数字 chat id"
					} else if name := strings.TrimPrefix(first[0], "@"); name != "" {
						chat = "@" + name
						item["kind"] = "username"
					}
				}
			}
			if chat == "" && item["kind"] != "invite" {
				if match := telegramTargetName.FindStringSubmatch(raw); len(match) > 0 {
					chat = "@" + match[1]
					item["kind"] = "username"
				} else {
					compact := strings.Join(strings.Fields(raw), "")
					if telegramTargetID.MatchString(compact) {
						chat = compact
					} else {
						chat = telegramEmbeddedID.FindString(raw)
					}
					if chat != "" {
						item["kind"] = "numeric"
					}
				}
			}
			if chat != "" {
				item["chatId"] = chat
			} else if item["kind"] != "invite" {
				item["warning"] = "无法识别为频道/群/chat id（推送给用户需填数字 id，且对方需先 /start 这个 Bot）"
			}
		}
		if chat != "" && !seen[chat] {
			seen[chat] = true
			targets = append(targets, chat)
		}
		items = append(items, item)
	}
	key := "resolved"
	if discord {
		key = "previews"
	}
	return object{"targets": targets, key: items}, nil
}
