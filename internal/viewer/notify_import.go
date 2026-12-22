package viewer

import (
	"context"
	"errors"
	"regexp"
	"strings"
	"time"

	"gorm.io/gorm"

	"weibogroup/internal/models"
	"weibogroup/internal/pgnotify"
)

var allowedImportRuleFields = map[string]bool{
	"index":             true,
	"ok":                true,
	"platform":          true,
	"channelConfigId":   true,
	"chatId":            true,
	"targetId":          true,
	"name":              true,
	"keywords":          true,
	"matchType":         true,
	"messageTypes":      true,
	"sourceAccounts":    true,
	"sourceGroups":      true,
	"sourceSenderUids":  true,
	"sourceSenderNames": true,
	"ingestSources":     true,
	"template":          true,
	"pushStrategy":      true,
	"enabled":           true,
}

type importTargetRow struct {
	ID              int    `gorm:"column:id"`
	Platform        string `gorm:"column:platform"`
	ChannelConfigID int    `gorm:"column:channel_config_id"`
	ChatID          string `gorm:"column:chat_id"`
}

type targetLookupKey struct {
	platform  string
	channelID int
	chatID    string
}

func validateImportRuleRow(
	i int,
	raw object,
	targetByID map[int]importTargetRow,
	targetByKey map[targetLookupKey]importTargetRow,
	ownedAccounts map[string]struct{},
) object {
	draft, message := normalizeRule(raw, false)
	if message == "" {
		message = validateAdminRuleDraft(draft)
	}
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
	for key := range draft {
		if !allowedImportRuleFields[key] {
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
	case raw["targetId"] != nil && (tid <= 0 || tid != float64(int(tid))):
		message = "targetId 必须是正整数"
	case tid <= 0 && chat == "":
		message = "缺少 targetId 或 chatId"
	case message == "" && len(splitNotifyList(draft["keywords"]))+len(splitNotifyList(draft["messageTypes"]))+len(splitNotifyList(draft["sourceSenderUids"]))+len(splitNotifyList(draft["sourceSenderNames"])) == 0:
		message = "至少需要一个关键词、消息类型或发送者条件"
	}
	if message == "" {
		var target importTargetRow
		var found bool
		if int(tid) > 0 {
			target, found = targetByID[int(tid)]
		} else {
			target, found = targetByKey[targetLookupKey{platform: platform, channelID: int(n), chatID: chat}]
		}
		if !found || target.Platform != platform || float64(target.ChannelConfigID) != n {
			if tid > 0 {
				message = "推送目标不属于指定的平台和渠道"
			} else {
				message = "未找到匹配的推送目标"
			}
		} else {
			draft["targetId"] = float64(target.ID)
		}
	}
	if message == "" {
		for _, account := range splitNotifyList(draft["sourceAccounts"]) {
			if _, ok := ownedAccounts[account]; !ok {
				message = "来源账号不属于当前用户"
				break
			}
		}
	}
	draft["ok"] = message == ""
	if message != "" {
		draft["error"] = message
	}
	return draft
}

func (s *Server) importNotifyRules(r *request) (any, error) {
	inputs, _ := r.body["rows"].([]any)
	results := make([]object, 0, len(inputs))

	targetByID := map[int]importTargetRow{}
	targetByKey := map[targetLookupKey]importTargetRow{}
	ownedAccounts := map[string]struct{}{}

	if len(inputs) > 0 {
		db := s.gdb(r.Context())
		var wantTargetIDs []int
		var wantChatIDs []string
		seenTID := map[int]bool{}
		seenChat := map[string]bool{}
		needAccounts := false
		for _, input := range inputs {
			raw, _ := input.(map[string]any)
			if raw == nil {
				continue
			}
			if tid, _ := number(raw["targetId"]); int(tid) > 0 {
				id := int(tid)
				if !seenTID[id] {
					seenTID[id] = true
					wantTargetIDs = append(wantTargetIDs, id)
				}
			} else if chat := strings.TrimSpace(txt(raw["chatId"])); chat != "" {
				if !seenChat[chat] {
					seenChat[chat] = true
					wantChatIDs = append(wantChatIDs, chat)
				}
			}
			if !needAccounts && len(splitNotifyList(raw["sourceAccounts"])) > 0 {
				needAccounts = true
			}
		}
		if len(wantTargetIDs) > 0 || len(wantChatIDs) > 0 {
			var targetRows []importTargetRow
			tq := db.Model(&models.PushTarget{}).
				Select("id, platform, channel_config_id, chat_id").
				Where("owner_user_id = ?", r.owner)
			switch {
			case len(wantTargetIDs) > 0 && len(wantChatIDs) > 0:
				tq = tq.Where("id IN ? OR chat_id IN ?", wantTargetIDs, wantChatIDs)
			case len(wantTargetIDs) > 0:
				tq = tq.Where("id IN ?", wantTargetIDs)
			case len(wantChatIDs) > 0:
				tq = tq.Where("chat_id IN ?", wantChatIDs)
			}
			if err := tq.Order("platform, channel_config_id, chat_id").Scan(&targetRows).Error; err != nil {
				return nil, err
			}
			for _, t := range targetRows {
				targetByID[t.ID] = t
				k := targetLookupKey{platform: t.Platform, channelID: t.ChannelConfigID, chatID: t.ChatID}
				if _, exists := targetByKey[k]; !exists {
					targetByKey[k] = t
				}
			}
		}
		if needAccounts {
			var accountIDs []string
			if err := db.Model(&models.Account{}).
				Where("owner_user_id = ?", r.owner).
				Pluck("account_id", &accountIDs).Error; err != nil {
				return nil, err
			}
			for _, a := range accountIDs {
				ownedAccounts[a] = struct{}{}
			}
		}
	}

	for i, input := range inputs {
		raw, _ := input.(map[string]any)
		results = append(results, validateImportRuleRow(i, raw, targetByID, targetByKey, ownedAccounts))
	}
	apply := r.body["apply"] == true
	if apply {
		for _, result := range results {
			if result["ok"] != true || result["targetId"] == nil {
				r.status = 400
				return object{"ok": false, "error": "导入预检失败", "results": results}, nil
			}
		}
		if len(results) > 0 {
			err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
				return importNotifyRulesBatch(r.Context(), tx, r.owner, results)
			})
			if errors.Is(err, errNotifyTarget) || errors.Is(err, errNotifySource) {
				return notifyFailure(r, 400, err.Error())
			}
			if err != nil {
				return nil, err
			}
		}
	}
	return object{"ok": true, "applied": apply, "results": results}, nil
}

func importNotifyRulesBatch(ctx context.Context, tx *gorm.DB, owner string, results []object) error {
	uniqueAccounts := make([]string, 0)
	seenAccount := map[string]struct{}{}
	uniqueTargetIDs := make([]int, 0, len(results))
	seenTargetID := map[int]struct{}{}
	for _, draft := range results {
		for _, a := range splitNotifyList(draft["sourceAccounts"]) {
			if _, ok := seenAccount[a]; !ok {
				seenAccount[a] = struct{}{}
				uniqueAccounts = append(uniqueAccounts, a)
			}
		}
		tidNum, _ := number(draft["targetId"])
		tid := int(tidNum)
		if tid <= 0 {
			return errNotifyTarget
		}
		if _, ok := seenTargetID[tid]; !ok {
			seenTargetID[tid] = struct{}{}
			uniqueTargetIDs = append(uniqueTargetIDs, tid)
		}
	}
	if len(uniqueAccounts) > 0 {
		var ownedCount int64
		if err := tx.WithContext(ctx).Model(&models.Account{}).
			Where("owner_user_id = ? AND account_id IN ?", owner, uniqueAccounts).
			Distinct("account_id").
			Count(&ownedCount).Error; err != nil {
			return err
		}
		if ownedCount != int64(len(uniqueAccounts)) {
			return errNotifySource
		}
	}
	var targetRows []struct {
		ID              int    `gorm:"column:id"`
		Platform        string `gorm:"column:platform"`
		ChannelConfigID int    `gorm:"column:channel_config_id"`
	}
	if err := tx.WithContext(ctx).Model(&models.PushTarget{}).
		Select("id, platform, channel_config_id").
		Where("id IN ? AND owner_user_id = ?", uniqueTargetIDs, owner).
		Scan(&targetRows).Error; err != nil {
		return err
	}
	targetMap := make(map[int]struct {
		platform  string
		channelID int
	}, len(targetRows))
	for _, row := range targetRows {
		targetMap[row.ID] = struct {
			platform  string
			channelID int
		}{platform: row.Platform, channelID: row.ChannelConfigID}
	}
	for _, draft := range results {
		platform := defaultText(draft["platform"], "telegram")
		chNum, _ := number(draft["channelConfigId"])
		tidNum, _ := number(draft["targetId"])
		target, ok := targetMap[int(tidNum)]
		if !ok || target.platform != platform || target.channelID != int(chNum) {
			return errNotifyTarget
		}
	}

	now := time.Now().Unix()
	rules := make([]models.MonitorRule, 0, len(results))
	for _, draft := range results {
		rules = append(rules, models.MonitorRule{
			OwnerUserID:       owner,
			Platform:          defaultText(draft["platform"], "telegram"),
			Name:              txt(draft["name"]),
			Keywords:          string(jsonBytes(draft["keywords"])),
			MatchType:         defaultText(draft["matchType"], "contains"),
			MessageTypes:      string(jsonBytes(draft["messageTypes"])),
			SourceAccounts:    string(jsonBytes(draft["sourceAccounts"])),
			SourceGroups:      string(jsonBytes(draft["sourceGroups"])),
			SourceSenderUIDs:  string(jsonBytes(draft["sourceSenderUids"])),
			SourceSenderNames: string(jsonBytes(draft["sourceSenderNames"])),
			IngestSources:     string(jsonBytes(draft["ingestSources"])),
			Enabled:           enabledInt(draft["enabled"]),
			CreatedBy:         "admin",
			CreatedAt:         now,
			UpdatedAt:         now,
		})
	}
	ruleCols := []string{
		"owner_user_id", "platform", "created_by", "created_at", "updated_at",
		"name", "keywords", "match_type", "message_types", "source_accounts", "source_groups",
		"source_sender_uids", "source_sender_names", "ingest_sources", "enabled",
	}
	if err := tx.WithContext(ctx).Select(ruleCols).CreateInBatches(&rules, 500).Error; err != nil {
		return err
	}

	dests := make([]models.MonitorRuleDestination, 0, len(results))
	for i, draft := range results {
		strategy := draft["pushStrategy"]
		if strategy == nil {
			strategy = object{}
		}
		tidNum, _ := number(draft["targetId"])
		dests = append(dests, models.MonitorRuleDestination{
			OwnerUserID:      owner,
			Platform:         defaultText(draft["platform"], "telegram"),
			RuleID:           rules[i].ID,
			TargetID:         int(tidNum),
			Template:         txt(draft["template"]),
			PushStrategyJSON: string(jsonBytes(strategy)),
			Enabled:          1,
			CreatedAt:        now,
			UpdatedAt:        now,
		})
	}
	if err := tx.WithContext(ctx).Omit("id").
		Select("owner_user_id", "platform", "rule_id", "target_id", "template", "push_strategy", "enabled", "created_at", "updated_at").
		CreateInBatches(&dests, 500).Error; err != nil {
		return err
	}
	if len(rules) > 0 {
		pgnotify.Notify(ctx, tx, pgnotify.ChannelMonitorRules)
	}
	return nil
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
