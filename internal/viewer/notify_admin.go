package viewer

import (
	"bytes"
	"context"
	"crypto/rand"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"

	tgbot "github.com/go-telegram/bot"
	"golang.org/x/net/proxy"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/jsvalue"
	"weibogroup/internal/models"
	"weibogroup/internal/pgnotify"
)

const (
	authCodeAlphabet       = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"
	defaultAuthCodeTTLSec  = 24 * 60 * 60
	notifyHeartbeatStaleS  = 90
	notifyDiagnosticsMaxS  = 31 * 86400
	defaultTelegramAPIRoot = "https://api.telegram.org"
	defaultDiscordAPIBase  = "https://discord.com/api/v10"
)

var (
	failRateLimitRe = regexp.MustCompile(`(?i)429|too many|rate.?limit|retry.?after`)
	failAuthRe      = regexp.MustCompile(`(?i)401|unauthori[sz]ed|invalid.{0,12}token`)
	failPermRe      = regexp.MustCompile(`(?i)403|forbidden|permission|not enough rights`)
	failTargetRe    = regexp.MustCompile(`(?i)chat not found|channel not found|unknown channel|bot.{0,15}blocked|user.{0,15}deactivated`)
	failUncertainRe = regexp.MustCompile(`(?i)uncertain|unknown.{0,10}delivery`)
	failNetworkRe   = regexp.MustCompile(`(?i)timeout|timed out|ECONN|ENOTFOUND|EAI_AGAIN|network|fetch failed`)
)

func (s *Server) registerNotificationAdmin() {
	if !s.groups["notification-admin"] {
		return
	}
	s.route("notification-admin", "GET", "/api/admin/channels", s.listAdminChannels)
	s.route("notification-admin", "POST", "/api/admin/channels", s.createAdminChannel)
	s.route("notification-admin", "PATCH", "/api/admin/channels/{platform}/{id}", s.updateAdminChannel)
	s.route("notification-admin", "DELETE", "/api/admin/channels/{platform}/{id}", s.deleteAdminChannel)
	s.route("notification-admin", "POST", "/api/admin/channels/{platform}/{id}/test", s.testAdminChannel)
	s.route("notification-admin", "POST", "/api/admin/targets/{id}/test", s.testAdminTarget)

	s.route("notification-admin", "GET", "/api/admin/whitelist", s.listAdminWhitelist)
	s.route("notification-admin", "POST", "/api/admin/whitelist", s.createAdminWhitelist)
	s.route("notification-admin", "PATCH", "/api/admin/whitelist/{id}", s.updateAdminWhitelist)
	s.route("notification-admin", "DELETE", "/api/admin/whitelist/{id}", s.deleteAdminWhitelist)
	s.route("notification-admin", "GET", "/api/admin/whitelist/{id}/overview", s.getAdminWhitelistOverview)

	s.route("notification-admin", "GET", "/api/admin/auth-codes", s.listAdminAuthCodes)
	s.route("notification-admin", "POST", "/api/admin/auth-codes", s.createAdminAuthCode)
	s.route("notification-admin", "DELETE", "/api/admin/auth-codes/{id}", s.deleteAdminAuthCode)

	s.route("notification-admin", "GET", "/api/admin/stats/overview", s.getNotifyOverview)
	s.route("notification-admin", "GET", "/api/admin/stats/by-chat", s.getNotifyStatsByChat)
	s.route("notification-admin", "GET", "/api/admin/stats/by-rule", s.getNotifyStatsByRule)
	s.route("notification-admin", "GET", "/api/admin/stats/by-keyword", s.getNotifyStatsByKeyword)
	s.route("notification-admin", "GET", "/api/admin/push-jobs", s.listAdminPushJobs)
	s.route("notification-admin", "POST", "/api/admin/push-jobs/{id}/retry", s.retryAdminPushJob)
	s.route("notification-admin", "GET", "/api/admin/activity-logs", s.listAdminActivityLogs)

	s.route("notification-admin", "GET", "/api/v1/notification-channels", s.getExternalNotificationChannels)
	s.route("notification-admin", "GET", "/api/v1/notifications/stats", s.getExternalNotificationStats)
	s.route("notification-admin", "GET", "/api/v1/notifications/push-jobs", s.getExternalNotificationPushJobs)
}

func maskSecret(v string) string {
	if v == "" {
		return ""
	}
	if len(v) <= 12 {
		if len(v) <= 2 {
			return v + "..." + v
		}
		return v[:2] + "..." + v[len(v)-2:]
	}
	return v[:8] + "..." + v[len(v)-4:]
}

func maskAuthCode(code string) string {
	if len(code) <= 4 {
		return "****"
	}
	return code[:2] + "****" + code[len(code)-2:]
}

func generateAuthCode(length int) (string, error) {
	if length <= 0 {
		length = 8
	}
	var b strings.Builder
	b.Grow(length)
	maxIdx := big.NewInt(int64(len(authCodeAlphabet)))
	for i := 0; i < length; i++ {
		n, err := rand.Int(rand.Reader, maxIdx)
		if err != nil {
			return "", err
		}
		b.WriteByte(authCodeAlphabet[n.Int64()])
	}
	return b.String(), nil
}

func isPermissionLevel(v string) bool {
	return v == "owner" || v == "admin" || v == "viewer"
}

func parseBoolQueryOpt(q url.Values, key string) *bool {
	if !q.Has(key) {
		return nil
	}
	val := q.Get(key) == "1" || q.Get(key) == "true"
	return &val
}

func optBoolArg(b bool) int {
	if b {
		return 1
	}
	return 0
}

func notifyIntVal(v any) (int64, bool) {
	switch x := v.(type) {
	case float64:
		if math.IsNaN(x) || math.IsInf(x, 0) {
			return 0, false
		}
		return int64(x), true
	case int:
		return int64(x), true
	case int64:
		return x, true
	default:
		return 0, false
	}
}

func notifyFloatSuccessRate(sentCount, pushCount int64) float64 {
	if pushCount <= 0 {
		return 1
	}
	return math.Round((float64(sentCount)/float64(pushCount))*10000) / 10000
}

func failureCategory(msg sql.NullString) any {
	if !msg.Valid || msg.String == "" {
		return nil
	}
	s := msg.String
	switch {
	case failRateLimitRe.MatchString(s):
		return "rate_limited"
	case failAuthRe.MatchString(s):
		return "authentication"
	case failPermRe.MatchString(s):
		return "permission"
	case failTargetRe.MatchString(s):
		return "target_unavailable"
	case failUncertainRe.MatchString(s):
		return "delivery_uncertain"
	case failNetworkRe.MatchString(s):
		return "network"
	default:
		return "provider_error"
	}
}

func parseNotifyPathID(r *request, invalidMsg string) (int64, error) {
	id, err := strconv.ParseInt(r.PathValue("id"), 10, 64)
	if err != nil {
		return 0, invalid(invalidMsg)
	}
	return id, nil
}

func checkNotifyRowsAffected(res *gorm.DB, code, notFoundMsg string) error {
	if res.Error != nil {
		return res.Error
	}
	if res.RowsAffected == 0 {
		return apiError{404, code, notFoundMsg}
	}
	return nil
}

func (s *Server) logNotifyActivity(ctx context.Context, db *gorm.DB, owner, kind, action, platform string, channelID int64, chatID string, detail object) {
	detailStr := "{}"
	if detail != nil {
		if raw, err := json.Marshal(detail); err == nil {
			detailStr = string(raw)
		}
	}
	_ = db.WithContext(ctx).Omit("id").Create(&models.ActivityLog{
		OwnerUserID:     owner,
		Kind:            kind,
		Platform:        platform,
		ChannelConfigID: int(channelID),
		ChatID:          chatID,
		UserID:          "",
		Action:          action,
		DetailJSON:      detailStr,
		CreatedAt:       time.Now().Unix(),
	}).Error
}

type notifyPlatformSpec struct {
	table       string
	alias       string
	endpointCol string
	hbPrefix    string
	notFoundMsg string
}

func lookupNotifyPlatform(platform string) (notifyPlatformSpec, bool) {
	switch platform {
	case "telegram":
		return notifyPlatformSpec{
			table:       "telegram_bots",
			alias:       "b",
			endpointCol: "api_root",
			hbPrefix:    "telegram-bot:",
			notFoundMsg: "Bot 不存在",
		}, true
	case "discord":
		return notifyPlatformSpec{
			table:       "discord_configs",
			alias:       "d",
			endpointCol: "api_base",
			hbPrefix:    "discord-bot:",
			notFoundMsg: "Discord 配置不存在",
		}, true
	default:
		return notifyPlatformSpec{}, false
	}
}

type notifyChannelCred struct {
	BotToken  string `gorm:"column:bot_token"`
	ProxyType string `gorm:"column:proxy_type"`
	ProxyHost string `gorm:"column:proxy_host"`
	ProxyPort int    `gorm:"column:proxy_port"`
	ProxyUser string `gorm:"column:proxy_username"`
	ProxyPass string `gorm:"column:proxy_password"`
	Endpoint  string `gorm:"column:endpoint"`
	Locale    string `gorm:"column:locale"`
}

func (s *Server) loadOwnedChannelCred(ctx context.Context, owner, platform string, channelID int64) (notifyChannelCred, error) {
	spec, ok := lookupNotifyPlatform(platform)
	if !ok {
		return notifyChannelCred{}, apiError{400, "INVALID_REQUEST", "仅支持 Telegram 或 Discord 平台"}
	}
	var cred notifyChannelCred
	a := spec.alias
	err := s.gdb(ctx).Table(spec.table+" AS "+a).
		Joins("JOIN notification_channels AS c ON c.platform = ? AND c.channel_config_id = "+a+".id AND c.owner_user_id = "+a+".owner_user_id", platform).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: a + ".id"}, Value: channelID}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: a + ".owner_user_id"}, Value: owner}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "c.deleted_at"}, Value: nil}).
		Select(a + ".bot_token, " + a + ".proxy_type, " + a + ".proxy_host, " + a + ".proxy_port, " + a + ".proxy_username, " + a + ".proxy_password, " + a + "." + spec.endpointCol + " AS endpoint, c.locale").
		Take(&cred).Error
	if isNotFound(err) {
		return notifyChannelCred{}, apiError{404, "CHANNEL_NOT_FOUND", spec.notFoundMsg}
	}
	return cred, err
}

func (s *Server) hasOwnedNotificationChannel(ctx context.Context, owner, platform string, channelID int64) (bool, error) {
	spec, ok := lookupNotifyPlatform(platform)
	if !ok {
		return false, nil
	}
	var cnt int64
	a := spec.alias
	err := s.gdb(ctx).Table(spec.table+" AS "+a).
		Joins("JOIN notification_channels AS c ON c.platform = ? AND c.channel_config_id = "+a+".id AND c.owner_user_id = "+a+".owner_user_id", platform).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: a + ".id"}, Value: channelID}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: a + ".owner_user_id"}, Value: owner}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "c.deleted_at"}, Value: nil}).
		Count(&cnt).Error
	return cnt > 0, err
}

func parseHeartbeatCounters(raw any) object {
	if m := obj(raw); m != nil {
		return m
	}
	if s, ok := raw.(string); ok && strings.TrimSpace(s) != "" {
		var m object
		if json.Unmarshal([]byte(s), &m) == nil {
			return m
		}
	}
	return nil
}

func formatHeartbeatTimestamp(v any) any {
	n, ok := notifyIntVal(v)
	if !ok || n <= 0 {
		return nil
	}
	if n >= 1_000_000_000_000 {
		return time.UnixMilli(n).UTC().Format(time.RFC3339)
	}
	return time.Unix(n, 0).UTC().Format(time.RFC3339)
}

type heartbeatState struct {
	pollerState         string
	hasFreshBeat        bool
	hasValidBeat        bool
	lastBeat            int64
	consecutiveFailures int64
	nextRetryRaw        any
	lastError           any
	botUsername         any
}

func extractHeartbeatState(enabled bool, hbStatus string, hbLastBeat, hbCounters any, now int64) heartbeatState {
	lastBeat, hasBeat := notifyIntVal(hbLastBeat)
	hasValidBeat := hasBeat && lastBeat > 0
	hasFreshBeat := enabled && hasValidBeat && (now-lastBeat) <= notifyHeartbeatStaleS

	pollerState := "disabled"
	if enabled {
		pollerState = "unknown"
		if hasValidBeat {
			if (now - lastBeat) > notifyHeartbeatStaleS {
				pollerState = "offline"
			} else if hbStatus == "degraded" || hbStatus == "active" {
				pollerState = hbStatus
			}
		}
	}
	st := heartbeatState{
		pollerState:  pollerState,
		hasFreshBeat: hasFreshBeat,
		hasValidBeat: hasValidBeat,
		lastBeat:     lastBeat,
	}
	if counters := parseHeartbeatCounters(hbCounters); counters != nil {
		if u := strings.TrimPrefix(strings.TrimSpace(txt(counters["botUsername"])), "@"); u != "" {
			st.botUsername = u
		}
		if cf, ok := notifyIntVal(counters["consecutiveFailures"]); ok && cf >= 0 {
			st.consecutiveFailures = cf
		}
		st.nextRetryRaw = counters["nextRetryAt"]
		if le := strings.TrimSpace(txt(counters["lastError"])); le != "" {
			st.lastError = le
		}
	}
	return st
}

func enrichAdminChannelRow(row object, now int64) {
	row["botToken"] = maskSecret(txt(row["rawToken"]))
	delete(row, "rawToken")

	hasProxyPassword := txt(row["rawProxyPassword"]) != ""
	delete(row, "rawProxyPassword")
	pt := strings.ToLower(jsvalue.Trim(txt(row["proxyType"])))
	row["proxyConfigured"] = pt != "" && pt != "none" && jsvalue.Trim(txt(row["proxyHost"])) != ""
	row["hasProxyPassword"] = hasProxyPassword

	enabledNum, _ := notifyIntVal(row["enabled"])
	enabled := enabledNum == 1
	if b, ok := row["enabled"].(bool); ok {
		enabled = b
	}
	hbStatus := txt(row["hbStatus"])
	hb := extractHeartbeatState(enabled, hbStatus, row["hbLastBeat"], row["hbCounters"], now)

	var lastBeatAt any
	if hb.hasValidBeat {
		lastBeatAt = time.Unix(hb.lastBeat, 0).UTC().Format(time.RFC3339)
	}
	var polling any
	if hb.hasFreshBeat {
		polling = object{
			"sessionStatus": hbStatus,
			"breakerState":  txt(row["hbBreaker"]),
			"lastPollOkAt":  row["hbLastPollOk"],
			"counters":      row["hbCounters"],
		}
	}
	row["pollingStatus"] = polling
	row["botUsername"] = hb.botUsername
	row["pollerState"] = hb.pollerState
	row["lastBeatAt"] = lastBeatAt
	row["consecutiveFailures"] = hb.consecutiveFailures
	row["nextRetryAt"] = formatHeartbeatTimestamp(hb.nextRetryRaw)
	row["lastError"] = hb.lastError

	delete(row, "hbStatus")
	delete(row, "hbBreaker")
	delete(row, "hbLastBeat")
	delete(row, "hbLastPollOk")
	delete(row, "hbCounters")
}

func (s *Server) listAdminChannels(r *request) (any, error) {
	platform := r.q.Get("platform")
	if platform == "" {
		platform = "telegram"
	}
	spec, ok := lookupNotifyPlatform(platform)
	if !ok {
		return object{"channels": []object{}}, nil
	}
	now, err := s.currentEpoch(r.Context())
	if err != nil {
		return nil, err
	}
	db := s.gdb(r.Context())
	a := spec.alias
	extraCols := a + `.api_root AS "apiRoot"`
	if platform == "discord" {
		extraCols = a + `.application_id AS "applicationId", ` + a + `.api_base AS "apiBase"`
	}
	q := db.Table(spec.table+" AS "+a).
		Joins("JOIN notification_channels AS c ON c.platform = ? AND c.channel_config_id = "+a+".id AND c.owner_user_id = "+a+".owner_user_id", platform).
		Joins("LEFT JOIN worker_heartbeats AS h ON h.worker_key = ? || "+a+".id::text AND h.owner = "+a+".owner_user_id", spec.hbPrefix).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: a + ".owner_user_id"}, Value: r.owner}).
		Where(clause.Eq{Column: clause.Column{Raw: true, Name: "c.deleted_at"}, Value: nil}).
		Select(fmt.Sprintf(`%s.id, '%s' AS platform, %s.label, %s.bot_token AS "rawToken", %s.enabled,
			%s.proxy_type AS "proxyType", %s.proxy_host AS "proxyHost", %s.proxy_port AS "proxyPort",
			%s.proxy_username AS "proxyUsername", %s.proxy_password AS "rawProxyPassword", %s, %s.default_target AS "defaultTarget",
			%s.remarks, c.locale, %s.created_at AS "createdAt", %s.updated_at AS "updatedAt",
			h.session_status AS "hbStatus", h.breaker_state AS "hbBreaker", h.last_beat_at AS "hbLastBeat",
			h.last_poll_ok_at AS "hbLastPollOk", h.counters_json AS "hbCounters"`,
			a, platform, a, a, a, a, a, a, a, a, extraCols, a, a, a, a)).
		Order(a + ".created_at ASC")
	rows, err := gormRows(db, q)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		enrichAdminChannelRow(row, now)
	}
	return object{"channels": rows}, nil
}

func (s *Server) createAdminChannel(r *request) (any, error) {
	platform := txt(r.body["platform"])
	if platform == "" {
		platform = "telegram"
	}
	if platform != "telegram" && platform != "discord" {
		return notifyFailure(r, 400, "不支持的平台")
	}
	baseField := "apiRoot"
	if platform == "discord" {
		baseField = "apiBase"
	}
	validatedBase, baseErr := validateNotifyBaseURL(txt(r.body[baseField]))
	if baseErr != nil {
		return nil, apiError{400, "INVALID_API_BASE", baseErr.Error()}
	}
	if host := jsvalue.Trim(txt(r.body["proxyHost"])); isBlockedMetadataHost(host) {
		return nil, apiError{400, "INVALID_PROXY_HOST", "proxyHost is not allowed"}
	}
	label := txt(r.body["label"])
	if label == "" {
		if platform == "discord" {
			label = "Discord"
		} else {
			label = "Bot"
		}
	}
	enabled := 1
	if b, ok := r.body["enabled"].(bool); ok && !b {
		enabled = 0
	}
	locale := txt(r.body["locale"])
	if locale == "" {
		locale = "zh-CN"
	}
	var port int64
	if p, ok := notifyIntVal(r.body["proxyPort"]); ok {
		port = p
	}
	var id int64
	err := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		now := time.Now().Unix()
		if platform == "discord" {
			type discordCreate struct {
				models.DiscordConfig
				Remarks string `gorm:"column:remarks"`
			}
			rec := discordCreate{
				DiscordConfig: models.DiscordConfig{
					OwnerUserID:   r.owner,
					Label:         label,
					BotToken:      txt(r.body["botToken"]),
					ApplicationID: txt(r.body["applicationId"]),
					APIBase:       validatedBase,
					ProxyType:     txt(r.body["proxyType"]),
					ProxyHost:     txt(r.body["proxyHost"]),
					ProxyPort:     int(port),
					ProxyUsername: txt(r.body["proxyUsername"]),
					ProxyPassword: txt(r.body["proxyPassword"]),
					DefaultTarget: txt(r.body["defaultTarget"]),
					Enabled:       enabled,
					CreatedAt:     now,
					UpdatedAt:     now,
				},
				Remarks: txt(r.body["remarks"]),
			}
			if err := tx.Omit("id").Create(&rec).Error; err != nil {
				return err
			}
			id = int64(rec.ID)
		} else {
			type botCreate struct {
				models.TelegramBot
				Remarks string `gorm:"column:remarks"`
			}
			rec := botCreate{
				TelegramBot: models.TelegramBot{
					OwnerUserID:   r.owner,
					Label:         label,
					BotToken:      txt(r.body["botToken"]),
					APIRoot:       validatedBase,
					ProxyType:     txt(r.body["proxyType"]),
					ProxyHost:     txt(r.body["proxyHost"]),
					ProxyPort:     int(port),
					ProxyUsername: txt(r.body["proxyUsername"]),
					ProxyPassword: txt(r.body["proxyPassword"]),
					DefaultTarget: txt(r.body["defaultTarget"]),
					Enabled:       enabled,
					CreatedAt:     now,
					UpdatedAt:     now,
				},
				Remarks: txt(r.body["remarks"]),
			}
			if err := tx.Omit("id").Create(&rec).Error; err != nil {
				return err
			}
			id = int64(rec.ID)
		}
		if err := tx.Create(&models.NotificationChannel{
			Platform:        platform,
			ChannelConfigID: int(id),
			OwnerUserID:     r.owner,
			Enabled:         enabled,
			Locale:          locale,
			DeletedAt:       nil,
			CreatedAt:       now,
			UpdatedAt:       now,
		}).Error; err != nil {
			return err
		}
		s.logNotifyActivity(r.Context(), tx, r.owner, "config", "channel.create", platform, id, "", nil)
		return nil
	})
	if err != nil {
		return nil, err
	}
	return object{"ok": true, "id": id}, nil
}

func (s *Server) updateAdminChannel(r *request) (any, error) {
	platform := r.PathValue("platform")
	id, err := parseNotifyPathID(r, "invalid channel id")
	if err != nil {
		return nil, err
	}
	if platform != "telegram" && platform != "discord" {
		return notifyFailure(r, 400, "不支持的平台")
	}
	baseField := "apiRoot"
	if platform == "discord" {
		baseField = "apiBase"
	}
	var validatedBase string
	_, hasBaseUpdate := r.body[baseField]
	if hasBaseUpdate {
		var baseErr error
		validatedBase, baseErr = validateNotifyBaseURL(txt(r.body[baseField]))
		if baseErr != nil {
			return nil, apiError{400, "INVALID_API_BASE", baseErr.Error()}
		}
	}
	if _, hasProxyHost := r.body["proxyHost"]; hasProxyHost {
		if host := jsvalue.Trim(txt(r.body["proxyHost"])); isBlockedMetadataHost(host) {
			return nil, apiError{400, "INVALID_PROXY_HOST", "proxyHost is not allowed"}
		}
	}
	var notFound bool
	txErr := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		if err := advisoryXactLockPair(tx, platform, id); err != nil {
			return err
		}
		now := time.Now().Unix()
		chUpdates := map[string]any{"updated_at": now}
		hasEnabled, enabledVal := false, true
		if b, ok := r.body["enabled"].(bool); ok {
			hasEnabled, enabledVal = true, b
			chUpdates["enabled"] = optBoolArg(b)
		}
		if l := txt(r.body["locale"]); l != "" {
			chUpdates["locale"] = l
		}
		res := tx.Model(&models.NotificationChannel{}).
			Where("platform = ? AND channel_config_id = ? AND owner_user_id = ? AND deleted_at IS NULL", platform, id, r.owner).
			Updates(chUpdates)
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			notFound = true
			return nil
		}
		if hasEnabled && !enabledVal {
			if err := tx.Model(&models.PushJob{}).
				Where("platform = ? AND channel_config_id = ? AND owner_user_id = ? AND status = 'sending'", platform, id, r.owner).
				Updates(map[string]any{"status": "queued", "claimed_at": nil, "claim_token": nil, "updated_at": now}).Error; err != nil {
				return err
			}
			if err := tx.Model(&models.PushJob{}).
				Where("platform = ? AND channel_config_id = ? AND owner_user_id = ? AND status IN ('queued', 'failed')", platform, id, r.owner).
				Updates(map[string]any{"status": "cancelled", "updated_at": now}).Error; err != nil {
				return err
			}
			if platform == "telegram" {
				if err := tx.Model(&models.AIJobPublication{}).
					Where("channel_config_id = ? AND owner_user_id = ? AND status = 'sending'", id, r.owner).
					Updates(map[string]any{"status": "queued", "claim_token": nil, "claimed_at": nil, "updated_at": now}).Error; err != nil {
					return err
				}
			}
		}

		updates := map[string]any{"updated_at": now}
		strFields := [][2]string{
			{"label", "label"},
			{"proxyType", "proxy_type"},
			{"proxyHost", "proxy_host"},
			{"proxyUsername", "proxy_username"},
			{"defaultTarget", "default_target"},
			{"remarks", "remarks"},
		}
		if platform == "discord" {
			strFields = append(strFields, [2]string{"applicationId", "application_id"}, [2]string{"apiBase", "api_base"})
		} else {
			strFields = append(strFields, [2]string{"apiRoot", "api_root"})
		}
		for _, f := range strFields {
			if _, ok := r.body[f[0]]; ok {
				if f[0] == baseField && hasBaseUpdate {
					updates[f[1]] = validatedBase
				} else {
					updates[f[1]] = txt(r.body[f[0]])
				}
			}
		}
		// Keep existing proxy password when omitted or blank on PATCH; clear only when explicitly requested.
		if pw := txt(r.body["proxyPassword"]); pw != "" {
			updates["proxy_password"] = pw
		} else if clearPW, ok := r.body["clearProxyPassword"].(bool); ok && clearPW {
			updates["proxy_password"] = ""
		}
		if tok := txt(r.body["botToken"]); tok != "" {
			updates["bot_token"] = tok
		}
		if port, ok := notifyIntVal(r.body["proxyPort"]); ok {
			updates["proxy_port"] = port
		}
		if hasEnabled {
			updates["enabled"] = optBoolArg(enabledVal)
		}
		var chModel any = &models.TelegramBot{}
		if platform == "discord" {
			chModel = &models.DiscordConfig{}
		}
		if err := tx.Model(chModel).Where("id = ? AND owner_user_id = ?", id, r.owner).Updates(updates).Error; err != nil {
			return err
		}
		s.logNotifyActivity(r.Context(), tx, r.owner, "config", "channel.update", platform, id, "", nil)
		return nil
	})
	if txErr != nil {
		return nil, txErr
	}
	if notFound {
		msg := "Telegram 配置不存在"
		if platform == "discord" {
			msg = "Discord 配置不存在"
		}
		return nil, apiError{404, "CHANNEL_NOT_FOUND", msg}
	}
	return object{"ok": true}, nil
}

func (s *Server) deleteAdminChannel(r *request) (any, error) {
	platform := r.PathValue("platform")
	id, err := parseNotifyPathID(r, "invalid channel id")
	if err != nil {
		return nil, err
	}
	var notFound bool
	txErr := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		if err := advisoryXactLockPair(tx, platform, id); err != nil {
			return err
		}
		now := time.Now().Unix()
		res := tx.Model(&models.NotificationChannel{}).
			Where("platform = ? AND channel_config_id = ? AND owner_user_id = ? AND deleted_at IS NULL", platform, id, r.owner).
			Updates(map[string]any{"enabled": 0, "deleted_at": now, "updated_at": now})
		if res.Error != nil {
			return res.Error
		}
		if res.RowsAffected == 0 {
			notFound = true
			return nil
		}
		if err := tx.Model(&models.PushJob{}).
			Where("platform = ? AND channel_config_id = ? AND owner_user_id = ? AND status IN ('queued', 'sending', 'failed')", platform, id, r.owner).
			Updates(map[string]any{"status": "cancelled", "last_error": "notification channel deleted", "claimed_at": nil, "claim_token": nil, "updated_at": now}).Error; err != nil {
			return err
		}
		if err := tx.Where("platform = ? AND channel_config_id = ? AND owner_user_id = ?", platform, id, r.owner).Delete(&models.PushTarget{}).Error; err != nil {
			return err
		}
		destSub := tx.Session(&gorm.Session{NewDB: true}).Model(&models.MonitorRuleDestination{}).
			Select("1").
			Where("monitor_rule_destinations.rule_id = monitor_rules.id")
		if err := tx.Where("platform = ? AND owner_user_id = ? AND NOT EXISTS (?)", platform, r.owner, destSub).Delete(&models.MonitorRule{}).Error; err != nil {
			return err
		}
		if err := tx.Where("platform = ? AND channel_config_id = ? AND owner_user_id = ?", platform, id, r.owner).Delete(&models.WhitelistGrant{}).Error; err != nil {
			return err
		}
		if platform == "discord" {
			return tx.Where("id = ? AND owner_user_id = ?", id, r.owner).Delete(&models.DiscordConfig{}).Error
		}
		return tx.Where("id = ? AND owner_user_id = ?", id, r.owner).Delete(&models.TelegramBot{}).Error
	})
	if txErr != nil {
		return nil, txErr
	}
	if notFound {
		return nil, apiError{404, "CHANNEL_NOT_FOUND", "渠道不存在"}
	}
	pgnotify.Notify(r.Context(), s.gdb(r.Context()), pgnotify.ChannelMonitorRules)
	return object{"ok": true}, nil
}

func newNotifyProxyHTTPClient(proxyType, proxyHost string, proxyPort int, username, password string) (*http.Client, error) {
	transport := http.DefaultTransport.(*http.Transport).Clone()
	transport.Proxy = nil
	dialer8s := &net.Dialer{Timeout: 8 * time.Second, KeepAlive: 30 * time.Second}
	transport.DialContext = dialer8s.DialContext
	pt := strings.ToLower(jsvalue.Trim(proxyType))
	host := jsvalue.Trim(proxyHost)
	if pt != "" && pt != "none" {
		if host == "" || proxyPort <= 0 || proxyPort > 65535 || isBlockedMetadataHost(host) {
			return nil, errors.New("invalid proxy host or port")
		}
		addr := net.JoinHostPort(host, strconv.Itoa(proxyPort))
		switch pt {
		case "http", "https":
			u := &url.URL{Scheme: pt, Host: addr}
			if username != "" || password != "" {
				u.User = url.UserPassword(username, password)
			}
			transport.Proxy = http.ProxyURL(u)
		case "socks5", "socks5h":
			var auth *proxy.Auth
			if username != "" || password != "" {
				auth = &proxy.Auth{User: username, Password: password}
			}
			dialer, err := proxy.SOCKS5("tcp", addr, auth, dialer8s)
			if err != nil {
				return nil, err
			}
			if ctxDialer, ok := dialer.(proxy.ContextDialer); ok {
				transport.DialContext = ctxDialer.DialContext
			} else {
				transport.DialContext = func(_ context.Context, network, a string) (net.Conn, error) {
					return dialer.Dial(network, a)
				}
			}
		default:
			return nil, fmt.Errorf("unsupported proxy type %q", pt)
		}
	}
	return &http.Client{
		Transport: transport,
		Timeout:   10 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error {
			return http.ErrUseLastResponse
		},
	}, nil
}

func sanitizeBotToken(msg, token string) string {
	if token == "" || msg == "" {
		return msg
	}
	return strings.ReplaceAll(msg, token, "[redacted]")
}

func isBlockedMetadataHost(host string) bool {
	h := strings.Trim(strings.ToLower(jsvalue.Trim(host)), "[]")
	if h == "" {
		return false
	}
	if h == "metadata.google.internal" || strings.HasSuffix(h, ".metadata.google.internal") || h == "metadata.goog" {
		return true
	}
	if ip := net.ParseIP(h); ip != nil {
		if ip.IsLinkLocalUnicast() || ip.IsLinkLocalMulticast() || ip.IsUnspecified() {
			return true
		}
		if ip4 := ip.To4(); ip4 != nil && ip4[0] == 100 && ip4[1] == 100 && ip4[2] == 100 && ip4[3] == 200 {
			return true
		}
	}
	return false
}

func validateNotifyBaseURL(raw string) (string, error) {
	base := strings.TrimRight(jsvalue.Trim(raw), "/")
	if base == "" {
		return "", nil
	}
	u, err := url.Parse(base)
	if err != nil || (u.Scheme != "http" && u.Scheme != "https") || u.Host == "" || u.User != nil {
		return "", errors.New("API base URL must be a valid http(s) URL without credentials")
	}
	if u.RawQuery != "" || u.Fragment != "" {
		return "", errors.New("API base URL must not contain query parameters or fragments")
	}
	if isBlockedMetadataHost(u.Hostname()) {
		return "", errors.New("API base host is not allowed")
	}
	return base, nil
}

func notifyBaseURL(raw, fallback string) (string, error) {
	base, err := validateNotifyBaseURL(raw)
	if err != nil {
		return "", err
	}
	if base == "" {
		return fallback, nil
	}
	return base, nil
}

func doNotifyHTTP(ctx context.Context, client *http.Client, method, endpoint, token string, headers map[string]string, payload any) (int, []byte, object) {
	var bodyReader io.Reader
	if payload != nil {
		bodyReader = bytes.NewReader(jsonBytes(payload))
	}
	req, err := http.NewRequestWithContext(ctx, method, endpoint, bodyReader)
	if err != nil {
		return 0, nil, object{"ok": false, "reason": "network", "error": sanitizeBotToken(err.Error(), token)}
	}
	for k, v := range headers {
		req.Header.Set(k, v)
	}
	resp, err := client.Do(req)
	if err != nil {
		return 0, nil, object{"ok": false, "reason": "network", "error": sanitizeBotToken(err.Error(), token)}
	}
	defer resp.Body.Close()
	body, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	return resp.StatusCode, body, nil
}

func telegramFailureReason(code int, desc string, forSend bool) string {
	switch code {
	case 401:
		return "unauthorized"
	case 403:
		if forSend {
			return "forbidden"
		}
	case 400, 404:
		if !forSend && code == 404 {
			return "unauthorized"
		}
		if forSend {
			if strings.Contains(strings.ToLower(desc), "chat not found") {
				return "chat_not_found"
			}
			return "bad_request"
		}
	case 429:
		if forSend {
			return "rate_limited"
		}
	}
	return "provider"
}

func discordFailureReason(status int, forSend bool) string {
	switch status {
	case 401:
		return "unauthorized"
	case 403:
		return "forbidden"
	case 404:
		if forSend {
			return "chat_not_found"
		}
	case 429:
		return "rate_limited"
	}
	return "provider"
}

type tgStatusSlot struct {
	code int
}

type tgStatusKey struct{}

type tgStatusHTTPClient struct {
	client *http.Client
}

func (c tgStatusHTTPClient) Do(req *http.Request) (*http.Response, error) {
	resp, err := c.client.Do(req)
	if resp != nil {
		if slot, ok := req.Context().Value(tgStatusKey{}).(*tgStatusSlot); ok {
			slot.code = resp.StatusCode
		}
	}
	return resp, err
}

func newAdminTelegramBot(client *http.Client, token, apiRoot string) (*tgbot.Bot, object) {
	base, err := notifyBaseURL(apiRoot, defaultTelegramAPIRoot)
	if err != nil {
		return nil, object{"ok": false, "reason": "network", "error": err.Error()}
	}
	b, err := tgbot.New(
		token,
		tgbot.WithServerURL(base),
		tgbot.WithHTTPClient(0, tgStatusHTTPClient{client: client}),
		tgbot.WithSkipGetMe(),
		tgbot.WithErrorsHandler(func(error) {}),
	)
	if err != nil {
		return nil, object{"ok": false, "reason": "network", "error": sanitizeBotToken(err.Error(), token)}
	}
	return b, nil
}

func mapAdminTelegramError(err error, httpStatus int, token string, forSend bool) object {
	var tmr *tgbot.TooManyRequestsError
	if errors.As(err, &tmr) {
		return object{"ok": false, "reason": telegramFailureReason(http.StatusTooManyRequests, tmr.Message, forSend), "error": sanitizeBotToken(tmr.Message, token)}
	}
	var mig *tgbot.MigrateError
	if errors.As(err, &mig) {
		return object{"ok": false, "reason": telegramFailureReason(http.StatusBadRequest, mig.Message, forSend), "error": sanitizeBotToken(mig.Message, token)}
	}
	var code int
	var desc string
	switch {
	case errors.Is(err, tgbot.ErrorUnauthorized):
		code = http.StatusUnauthorized
		desc = strings.TrimPrefix(err.Error(), tgbot.ErrorUnauthorized.Error()+", ")
	case errors.Is(err, tgbot.ErrorForbidden):
		code = http.StatusForbidden
		desc = strings.TrimPrefix(err.Error(), tgbot.ErrorForbidden.Error()+", ")
	case errors.Is(err, tgbot.ErrorBadRequest):
		code = http.StatusBadRequest
		desc = strings.TrimPrefix(err.Error(), tgbot.ErrorBadRequest.Error()+", ")
	case errors.Is(err, tgbot.ErrorNotFound):
		code = http.StatusNotFound
		desc = strings.TrimPrefix(err.Error(), tgbot.ErrorNotFound.Error()+", ")
	case errors.Is(err, tgbot.ErrorConflict):
		code = http.StatusConflict
		desc = strings.TrimPrefix(err.Error(), tgbot.ErrorConflict.Error()+", ")
	}
	if code > 0 {
		if desc == "" {
			desc = fmt.Sprintf("HTTP %d", code)
		}
		return object{"ok": false, "reason": telegramFailureReason(code, desc, forSend), "error": sanitizeBotToken(desc, token)}
	}
	if strings.Contains(err.Error(), "error decode response body") {
		return object{"ok": false, "reason": "network", "error": fmt.Sprintf("HTTP %d invalid response", httpStatus)}
	}
	if httpStatus > 0 && strings.Contains(err.Error(), "error response from telegram") {
		return object{"ok": false, "reason": telegramFailureReason(httpStatus, err.Error(), forSend), "error": sanitizeBotToken(err.Error(), token)}
	}
	return object{"ok": false, "reason": "network", "error": sanitizeBotToken(err.Error(), token)}
}

func validateTelegramGetMe(ctx context.Context, client *http.Client, token, apiRoot string) object {
	b, failObj := newAdminTelegramBot(client, token, apiRoot)
	if failObj != nil {
		return failObj
	}
	slot := &tgStatusSlot{}
	me, err := b.GetMe(context.WithValue(ctx, tgStatusKey{}, slot))
	if err != nil {
		return mapAdminTelegramError(err, slot.code, token, false)
	}
	return object{"ok": true, "botUsername": me.Username, "botName": me.FirstName}
}

func validateDiscordGetMe(ctx context.Context, client *http.Client, token, apiBase string) object {
	base, err := notifyBaseURL(apiBase, defaultDiscordAPIBase)
	if err != nil {
		return object{"ok": false, "reason": "network", "error": err.Error()}
	}
	endpoint := base + "/users/@me"
	status, body, netErr := doNotifyHTTP(ctx, client, http.MethodGet, endpoint, token, map[string]string{"Authorization": "Bot " + token}, nil)
	if netErr != nil {
		return netErr
	}
	if status < 200 || status >= 300 {
		var errBody struct {
			Message string `json:"message"`
		}
		_ = json.Unmarshal(body, &errBody)
		msg := strings.TrimSpace(errBody.Message)
		if msg == "" {
			msg = fmt.Sprintf("HTTP %d", status)
		}
		return object{"ok": false, "reason": discordFailureReason(status, false), "error": clipRunes(sanitizeBotToken(msg, token), 200)}
	}
	var parsed struct {
		Username   string `json:"username"`
		GlobalName string `json:"global_name"`
	}
	res := object{"ok": true}
	if json.Unmarshal(body, &parsed) == nil {
		if parsed.Username != "" {
			res["botUsername"] = parsed.Username
		}
		if parsed.GlobalName != "" {
			res["botName"] = parsed.GlobalName
		} else if parsed.Username != "" {
			res["botName"] = parsed.Username
		}
	}
	return res
}

func sendTelegramTestMessage(ctx context.Context, client *http.Client, token, apiRoot, chatID, text string) object {
	b, failObj := newAdminTelegramBot(client, token, apiRoot)
	if failObj != nil {
		return failObj
	}
	slot := &tgStatusSlot{}
	msg, err := b.SendMessage(context.WithValue(ctx, tgStatusKey{}, slot), &tgbot.SendMessageParams{
		ChatID: chatID,
		Text:   text,
	})
	if err != nil {
		return mapAdminTelegramError(err, slot.code, token, true)
	}
	return object{"ok": true, "messageId": strconv.Itoa(msg.ID)}
}

func sendDiscordTestMessage(ctx context.Context, client *http.Client, token, apiBase, channelID, text string) object {
	base, err := notifyBaseURL(apiBase, defaultDiscordAPIBase)
	if err != nil {
		return object{"ok": false, "reason": "network", "error": err.Error()}
	}
	endpoint := fmt.Sprintf("%s/channels/%s/messages", base, url.PathEscape(channelID))
	headers := map[string]string{
		"Authorization": "Bot " + token,
		"User-Agent":    "DiscordBot (https://github.com/weibogroup, 1.0)",
		"Content-Type":  "application/json",
	}
	status, body, netErr := doNotifyHTTP(ctx, client, http.MethodPost, endpoint, token, headers, object{
		"content":          text,
		"allowed_mentions": object{"parse": []string{}},
	})
	if netErr != nil {
		return netErr
	}
	if status < 200 || status >= 300 {
		var errBody struct {
			Message string `json:"message"`
		}
		_ = json.Unmarshal(body, &errBody)
		errMsg := strings.TrimSpace(errBody.Message)
		if errMsg == "" {
			errMsg = fmt.Sprintf("HTTP %d", status)
		}
		return object{"ok": false, "reason": discordFailureReason(status, true), "error": clipRunes(sanitizeBotToken(errMsg, token), 200)}
	}
	var parsed struct {
		ID string `json:"id"`
	}
	_ = json.Unmarshal(body, &parsed)
	return object{"ok": true, "messageId": parsed.ID}
}

func formatDefaultTargetTestMessage(locale, displayName, chatID string) string {
	targetLabel := strings.TrimSpace(displayName)
	if targetLabel == "" {
		targetLabel = chatID
	}
	if strings.HasPrefix(strings.ToLower(strings.TrimSpace(locale)), "en") {
		return fmt.Sprintf("✅ WeiboGroup test push succeeded\nTarget: %s (%s)", targetLabel, chatID)
	}
	return fmt.Sprintf("✅ WeiboGroup 测试推送成功\n目标：%s (%s)", targetLabel, chatID)
}

func (s *Server) testAdminChannel(r *request) (any, error) {
	platform := r.PathValue("platform")
	id, err := parseNotifyPathID(r, "invalid channel id")
	if err != nil {
		return nil, err
	}
	cred, err := s.loadOwnedChannelCred(r.Context(), r.owner, platform, id)
	if err != nil {
		return nil, err
	}
	client, cerr := newNotifyProxyHTTPClient(cred.ProxyType, cred.ProxyHost, cred.ProxyPort, cred.ProxyUser, cred.ProxyPass)
	if cerr != nil {
		return object{"ok": false, "reason": "network", "error": cerr.Error()}, nil
	}
	defer client.CloseIdleConnections()
	if platform == "discord" {
		return validateDiscordGetMe(r.Context(), client, cred.BotToken, cred.Endpoint), nil
	}
	return validateTelegramGetMe(r.Context(), client, cred.BotToken, cred.Endpoint), nil
}

func (s *Server) testAdminTarget(r *request) (any, error) {
	id, err := parseNotifyPathID(r, "invalid target id")
	if err != nil {
		return nil, err
	}
	customMsg := ""
	if r.body != nil {
		if rawMsg, exists := r.body["message"]; exists && rawMsg != nil {
			msg, ok := rawMsg.(string)
			if !ok {
				return nil, invalid("body/message must be string")
			}
			customMsg = strings.TrimSpace(msg)
			if len([]rune(customMsg)) > 2000 {
				return nil, invalid("body/message must NOT have more than 2000 characters")
			}
		}
	}
	db := s.gdb(r.Context())
	var target models.PushTarget
	err = db.Model(&models.PushTarget{}).
		Where("id = ? AND owner_user_id = ?", id, r.owner).
		Take(&target).Error
	if isNotFound(err) {
		return nil, apiError{404, "TARGET_NOT_FOUND", "推送目标不存在"}
	}
	if err != nil {
		return nil, err
	}

	logResult := func(res object) object {
		detail := object{"targetId": id, "ok": res["ok"] == true}
		for _, k := range []string{"messageId", "reason", "error"} {
			if v := txt(res[k]); v != "" {
				detail[k] = v
			}
		}
		s.logNotifyActivity(r.Context(), db, r.owner, "delivery", "target_tested", target.Platform, int64(target.ChannelConfigID), target.ChatID, detail)
		return res
	}

	if target.Platform != "telegram" && target.Platform != "discord" {
		return logResult(object{"ok": false, "reason": "unsupported_platform", "error": "不支持的推送平台"}), nil
	}
	cred, err := s.loadOwnedChannelCred(r.Context(), r.owner, target.Platform, int64(target.ChannelConfigID))
	if err != nil {
		return nil, err
	}
	text := customMsg
	if text == "" {
		text = formatDefaultTargetTestMessage(cred.Locale, target.DisplayName, target.ChatID)
	}
	client, cerr := newNotifyProxyHTTPClient(cred.ProxyType, cred.ProxyHost, cred.ProxyPort, cred.ProxyUser, cred.ProxyPass)
	if cerr != nil {
		return logResult(object{"ok": false, "reason": "network", "error": cerr.Error()}), nil
	}
	defer client.CloseIdleConnections()

	if target.Platform == "discord" {
		return logResult(sendDiscordTestMessage(r.Context(), client, cred.BotToken, cred.Endpoint, target.ChatID, text)), nil
	}
	return logResult(sendTelegramTestMessage(r.Context(), client, cred.BotToken, cred.Endpoint, target.ChatID, text)), nil
}

func (s *Server) listAdminWhitelist(r *request) (any, error) {
	db := s.gdb(r.Context())
	q := db.Model(&models.WhitelistGrant{}).Where("owner_user_id = ?", r.owner)
	if p := r.q.Get("platform"); p != "" {
		q = q.Where("platform = ?", p)
	}
	if r.q.Has("channelId") {
		q = q.Where("channel_config_id = ?", r.num("channelId", 0))
	}
	if chatID := r.q.Get("chatId"); chatID != "" {
		q = q.Where("chat_id = ?", chatID)
	}
	if level := r.q.Get("level"); level != "" {
		q = q.Where("level = ?", level)
	}
	if enabled := parseBoolQueryOpt(r.q, "enabled"); enabled != nil {
		q = q.Where("enabled = ?", optBoolArg(*enabled))
	}
	q = q.Select(`id, platform, channel_config_id AS "channelConfigId", chat_id AS "chatId", chat_type AS "chatType",
		display_name AS "displayName", user_id AS "userId", user_name AS "userName", level, source,
		auth_code_id AS "authCodeId", enabled, verified_at AS "verifiedAt", created_at AS "createdAt",
		updated_at AS "updatedAt", owner_user_id AS "ownerUserId"`).
		Order("platform ASC, channel_config_id ASC, chat_id ASC, user_id ASC")
	rows, err := gormRows(db, q)
	if err != nil {
		return nil, err
	}
	return object{"grants": rows}, nil
}

func (s *Server) createAdminWhitelist(r *request) (any, error) {
	level := txt(r.body["level"])
	if level != "" && !isPermissionLevel(level) {
		return nil, apiError{400, "INVALID_REQUEST", "无效的权限级别"}
	}
	if level == "" {
		level = "viewer"
	}
	platform := txt(r.body["platform"])
	if platform == "" {
		platform = "telegram"
	}
	channelID, ok := notifyIntVal(r.body["channelConfigId"])
	if !ok {
		channelID, _ = notifyIntVal(r.body["channelId"])
	}
	owned, err := s.hasOwnedNotificationChannel(r.Context(), r.owner, platform, channelID)
	if err != nil {
		return nil, err
	}
	if !owned {
		return nil, apiError{404, "CHANNEL_NOT_FOUND", "渠道不存在"}
	}
	enabled := 1
	if b, ok := r.body["enabled"].(bool); ok && !b {
		enabled = 0
	}
	now := time.Now().Unix()
	grant := models.WhitelistGrant{
		OwnerUserID:     r.owner,
		Platform:        platform,
		ChannelConfigID: int(channelID),
		ChatID:          txt(r.body["chatId"]),
		ChatType:        txt(r.body["chatType"]),
		DisplayName:     txt(r.body["displayName"]),
		UserID:          txt(r.body["userId"]),
		UserName:        txt(r.body["userName"]),
		Level:           level,
		Source:          "backend",
		AuthCodeID:      nil,
		Enabled:         enabled,
		VerifiedAt:      now,
		CreatedAt:       now,
		UpdatedAt:       now,
	}
	res := s.gdb(r.Context()).Omit("id").Clauses(clause.OnConflict{
		Columns: []clause.Column{{Name: "platform"}, {Name: "channel_config_id"}, {Name: "chat_id"}, {Name: "user_id"}},
		DoUpdates: clause.Assignments(map[string]any{
			"chat_type":    gorm.Expr("COALESCE(NULLIF(excluded.chat_type, ''), whitelist_grants.chat_type)"),
			"display_name": gorm.Expr("COALESCE(NULLIF(excluded.display_name, ''), whitelist_grants.display_name)"),
			"user_name":    gorm.Expr("COALESCE(NULLIF(excluded.user_name, ''), whitelist_grants.user_name)"),
			"level":        gorm.Expr("excluded.level"),
			"source":       gorm.Expr("excluded.source"),
			"auth_code_id": gorm.Expr("excluded.auth_code_id"),
			"enabled":      gorm.Expr("excluded.enabled"),
			"verified_at":  gorm.Expr("COALESCE(excluded.verified_at, whitelist_grants.verified_at)"),
			"updated_at":   now,
		}),
		Where: clause.Where{Exprs: []clause.Expression{
			clause.Expr{SQL: "whitelist_grants.owner_user_id = excluded.owner_user_id"},
		}},
	}).Create(&grant)
	if res.Error != nil {
		return nil, res.Error
	}
	if res.RowsAffected == 0 || grant.ID == 0 {
		return nil, apiError{403, "FORBIDDEN", "whitelist grant belongs to another user"}
	}
	return object{"ok": true, "id": grant.ID}, nil
}

func (s *Server) updateAdminWhitelist(r *request) (any, error) {
	id, err := parseNotifyPathID(r, "invalid grant id")
	if err != nil {
		return nil, err
	}
	if l := txt(r.body["level"]); l != "" && !isPermissionLevel(l) {
		return nil, apiError{400, "INVALID_REQUEST", "无效的权限级别"}
	}
	updates := map[string]any{"updated_at": time.Now().Unix()}
	if l := txt(r.body["level"]); l != "" {
		updates["level"] = l
	}
	if b, ok := r.body["enabled"].(bool); ok {
		updates["enabled"] = optBoolArg(b)
	}
	for _, f := range [][2]string{{"chatType", "chat_type"}, {"displayName", "display_name"}, {"userName", "user_name"}} {
		if _, ok := r.body[f[0]]; ok {
			updates[f[1]] = txt(r.body[f[0]])
		}
	}
	res := s.gdb(r.Context()).Model(&models.WhitelistGrant{}).
		Where("id = ? AND owner_user_id = ?", id, r.owner).
		Updates(updates)
	if err := checkNotifyRowsAffected(res, "GRANT_NOT_FOUND", "白名单不存在"); err != nil {
		return nil, err
	}
	return object{"ok": true}, nil
}

func (s *Server) deleteAdminWhitelist(r *request) (any, error) {
	id, err := parseNotifyPathID(r, "invalid grant id")
	if err != nil {
		return nil, err
	}
	res := s.gdb(r.Context()).Where("id = ? AND owner_user_id = ?", id, r.owner).Delete(&models.WhitelistGrant{})
	if err := checkNotifyRowsAffected(res, "GRANT_NOT_FOUND", "白名单不存在"); err != nil {
		return nil, err
	}
	return object{"ok": true}, nil
}

func (s *Server) getAdminWhitelistOverview(r *request) (any, error) {
	id, err := parseNotifyPathID(r, "invalid grant id")
	if err != nil {
		return nil, err
	}
	db := s.gdb(r.Context())
	grant, err := gormRow(db, db.Model(&models.WhitelistGrant{}).
		Where("id = ? AND owner_user_id = ?", id, r.owner).
		Select(`id, platform, channel_config_id AS "channelConfigId", chat_id AS "chatId", chat_type AS "chatType",
			display_name AS "displayName", user_id AS "userId", user_name AS "userName", level, source,
			auth_code_id AS "authCodeId", enabled, verified_at AS "verifiedAt", created_at AS "createdAt",
			updated_at AS "updatedAt", owner_user_id AS "ownerUserId"`))
	if isNotFound(err) {
		return nil, apiError{404, "GRANT_NOT_FOUND", "白名单不存在"}
	}
	if err != nil {
		return nil, err
	}
	platform := txt(grant["platform"])
	channelID, _ := notifyIntVal(grant["channelConfigId"])
	chatID := txt(grant["chatId"])

	rules, err := gormRows(db, db.Table("monitor_rules AS r").
		Joins("JOIN monitor_rule_destinations AS d ON d.rule_id = r.id").
		Joins("JOIN push_targets AS t ON t.id = d.target_id").
		Where("r.owner_user_id = ? AND r.platform = ? AND t.channel_config_id = ? AND t.chat_id = ?", r.owner, platform, channelID, chatID).
		Distinct(`r.id, r.platform, r.name, r.keywords, r.match_type AS "matchType",
			r.message_types AS "messageTypes",
			r.source_accounts AS "sourceAccounts", r.source_groups AS "sourceGroups",
			r.source_sender_uids AS "sourceSenderUids", r.source_sender_names AS "sourceSenderNames",
			r.ingest_sources AS "ingestSources", r.enabled, r.created_at AS "createdAt", r.updated_at AS "updatedAt"`).
		Order("r.created_at DESC, r.id DESC"))
	if err != nil {
		return nil, err
	}
	pushes, err := gormRows(db, db.Model(&models.PushJob{}).
		Where("owner_user_id = ? AND platform = ? AND channel_config_id = ? AND target_chat = ?", r.owner, platform, channelID, chatID).
		Select(`id, alert_event_id AS "alertEventId", platform, channel_config_id AS "channelConfigId",
			rule_id AS "ruleId", destination_id AS "destinationId", target_chat AS "targetChat",
			rule_hit_ids AS "ruleHitIds", template, status, attempts, next_retry_at AS "nextRetryAt",
			last_error AS "lastError", claimed_at AS "claimedAt", sent_at AS "sentAt",
			created_at AS "createdAt", updated_at AS "updatedAt"`).
		Order("created_at DESC, id DESC").
		Limit(20))
	if err != nil {
		return nil, err
	}
	logs, err := gormRows(db, db.Model(&models.ActivityLog{}).
		Where("owner_user_id = ? AND chat_id = ?", r.owner, chatID).
		Select(`id, kind, platform, channel_config_id AS "channelConfigId", chat_id AS "chatId",
			user_id AS "userId", action, detail_json AS "detailJson", created_at AS "createdAt"`).
		Order("created_at DESC, id DESC").
		Limit(20))
	if err != nil {
		return nil, err
	}
	return object{"grant": grant, "rules": rules, "pushes": pushes, "logs": logs}, nil
}

func (s *Server) listAdminAuthCodes(r *request) (any, error) {
	db := s.gdb(r.Context())
	rows, err := gormRows(db, db.Model(&models.AuthCode{}).
		Where("owner_user_id = ?", r.owner).
		Select(`id, code, level, note, max_uses AS "maxUses", used_count AS "usedCount",
			expires_at AS "expiresAt", created_by AS "createdBy", created_at AS "createdAt", owner_user_id AS "ownerUserId"`).
		Order("created_at DESC, id DESC").
		Limit(50))
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		row["code"] = maskAuthCode(txt(row["code"]))
	}
	return object{"codes": rows}, nil
}

func (s *Server) createAdminAuthCode(r *request) (any, error) {
	level := txt(r.body["level"])
	if level != "" && !isPermissionLevel(level) {
		return nil, apiError{400, "INVALID_REQUEST", "无效的权限级别"}
	}
	if level == "" {
		level = "admin"
	}
	now, err := s.currentEpoch(r.Context())
	if err != nil {
		return nil, err
	}
	expiresAt := now + defaultAuthCodeTTLSec
	if reqExp, ok := notifyIntVal(r.body["expiresAt"]); ok && reqExp > now {
		expiresAt = reqExp
	}
	maxUses := int64(1)
	if reqMax, ok := notifyIntVal(r.body["maxUses"]); ok && reqMax > 0 {
		maxUses = reqMax
	}
	note := txt(r.body["note"])

	db := s.gdb(r.Context())
	type authCodeCreate struct {
		models.AuthCode
		Note      string `gorm:"column:note"`
		CreatedBy string `gorm:"column:created_by"`
		CreatedAt int64  `gorm:"column:created_at"`
	}
	var id int64
	var code string
	for attempt := 0; attempt < 5; attempt++ {
		code, err = generateAuthCode(8)
		if err != nil {
			return nil, err
		}
		rec := authCodeCreate{
			AuthCode: models.AuthCode{
				OwnerUserID: r.owner,
				Code:        code,
				Level:       level,
				UsedCount:   0,
				MaxUses:     int(maxUses),
				ExpiresAt:   expiresAt,
			},
			Note:      note,
			CreatedBy: "admin",
			CreatedAt: now,
		}
		insErr := db.Omit("id").Create(&rec).Error
		if insErr == nil {
			id = int64(rec.ID)
			break
		}
		if !isUniqueViolation(insErr) || attempt == 4 {
			return nil, insErr
		}
	}
	s.logNotifyActivity(r.Context(), db, r.owner, "auth", "auth.code.create", "", 0, "", object{"level": level, "authCodeId": id})
	return object{"ok": true, "id": id, "code": code, "level": level, "expiresAt": expiresAt}, nil
}

func (s *Server) deleteAdminAuthCode(r *request) (any, error) {
	id, err := parseNotifyPathID(r, "invalid auth code id")
	if err != nil {
		return nil, err
	}
	res := s.gdb(r.Context()).Model(&models.AuthCode{}).
		Where("id = ? AND owner_user_id = ?", id, r.owner).
		Update("expires_at", time.Now().Unix())
	if err := checkNotifyRowsAffected(res, "AUTH_CODE_NOT_FOUND", "授权码不存在"); err != nil {
		return nil, err
	}
	return object{"ok": true}, nil
}

type notifyStatsQuery struct {
	owner     string
	platform  string
	channelID *int64
	chatID    string
	from      *int64
	to        *int64
}

func parseFromToQuery(r *request) (fromPtr, toPtr *int64, err error) {
	if r.q.Has("from") {
		v := int64(r.num("from", 0))
		fromPtr = &v
	}
	if r.q.Has("to") {
		v := int64(r.num("to", 0))
		toPtr = &v
	}
	if fromPtr != nil && toPtr != nil && *fromPtr > *toPtr {
		return nil, nil, apiError{400, "INVALID_RANGE", "from must be earlier than or equal to to"}
	}
	return fromPtr, toPtr, nil
}

func applyNotifyFilters(q *gorm.DB, f notifyStatsQuery, timeCol, platformCol, channelCol, chatCol string) *gorm.DB {
	if timeCol != "" {
		if f.from != nil {
			q = q.Where(clause.Gte{Column: clause.Column{Raw: true, Name: timeCol}, Value: *f.from})
		}
		if f.to != nil {
			q = q.Where(clause.Lte{Column: clause.Column{Raw: true, Name: timeCol}, Value: *f.to})
		}
	}
	if platformCol != "" && f.platform != "" {
		q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: platformCol}, Value: f.platform})
	}
	if channelCol != "" && f.channelID != nil {
		q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: channelCol}, Value: *f.channelID})
	}
	if chatCol != "" && f.chatID != "" {
		q = q.Where(clause.Eq{Column: clause.Column{Raw: true, Name: chatCol}, Value: f.chatID})
	}
	return q
}

func parseAdminNotifyStatsQuery(r *request) (notifyStatsQuery, error) {
	fromPtr, toPtr, err := parseFromToQuery(r)
	if err != nil {
		return notifyStatsQuery{}, err
	}
	f := notifyStatsQuery{
		owner:    r.owner,
		platform: r.q.Get("platform"),
		chatID:   r.q.Get("chatId"),
		from:     fromPtr,
		to:       toPtr,
	}
	if r.q.Has("channelId") {
		v := int64(r.num("channelId", 0))
		f.channelID = &v
	}
	return f, nil
}

func (s *Server) queryChatStats(ctx context.Context, f notifyStatsQuery) ([]object, error) {
	db := s.gdb(ctx)
	hitsQ := applyNotifyFilters(
		db.Table("rule_hits AS rh").
			Joins("JOIN monitor_rules AS mr ON mr.id = rh.rule_id").
			Joins("JOIN monitor_rule_destinations AS mrd ON mrd.rule_id = mr.id").
			Joins("JOIN push_targets AS pt2 ON pt2.id = mrd.target_id").
			Where("mr.owner_user_id = ?", f.owner),
		f, "rh.created_at", "mr.platform", "pt2.channel_config_id", "pt2.chat_id",
	)
	pushesQ := applyNotifyFilters(
		db.Table("push_jobs AS pj").
			Joins("JOIN monitor_rule_destinations AS mrd ON mrd.id = pj.destination_id").
			Where("pj.owner_user_id = ?", f.owner),
		f, "pj.created_at", "pj.platform", "pj.channel_config_id", "pj.target_chat",
	)
	mainQ := applyNotifyFilters(
		db.Table("push_targets AS pt").Where("pt.owner_user_id = ?", f.owner),
		f, "", "pt.platform", "pt.channel_config_id", "pt.chat_id",
	)
	hitsSub := hitsQ.Select("mrd.target_id, COUNT(rh.id)::int AS hit_count").Group("mrd.target_id")
	pushesSub := pushesQ.Select(`mrd.target_id, COUNT(pj.id)::int AS push_count,
		COUNT(*) FILTER (WHERE pj.status = 'sent')::int AS sent_count,
		COUNT(*) FILTER (WHERE pj.status IN ('failed', 'dead'))::int AS failed_count,
		COUNT(*) FILTER (WHERE pj.status = 'dead')::int AS dead_count`).Group("mrd.target_id")

	mainQ = mainQ.
		Joins("LEFT JOIN monitor_rule_destinations AS mrd ON mrd.target_id = pt.id").
		Joins("LEFT JOIN monitor_rules AS mr ON mr.id = mrd.rule_id").
		Joins("LEFT JOIN (?) AS ch ON ch.target_id = pt.id", hitsSub).
		Joins("LEFT JOIN (?) AS cp ON cp.target_id = pt.id", pushesSub).
		Select(`pt.id AS "targetId", pt.platform, pt.channel_config_id AS "channelConfigId",
			pt.chat_id AS "chatId", pt.chat_type AS "chatType", pt.display_name AS "displayName",
			pt.enabled AS "targetEnabled",
			COUNT(DISTINCT mr.id)::int AS "ruleCount",
			COALESCE(ch.hit_count, 0)::int AS "hitCount",
			COALESCE(cp.push_count, 0)::int AS "pushCount",
			COALESCE(cp.sent_count, 0)::int AS "sentCount",
			COALESCE(cp.failed_count, 0)::int AS "failedCount",
			COALESCE(cp.dead_count, 0)::int AS "deadCount"`).
		Group("pt.id, pt.platform, pt.channel_config_id, pt.chat_id, pt.chat_type, pt.display_name, pt.enabled, ch.hit_count, cp.push_count, cp.sent_count, cp.failed_count, cp.dead_count").
		Order("pt.platform ASC, pt.channel_config_id ASC, pt.chat_id ASC")
	return gormRows(db, mainQ)
}

func (s *Server) queryRuleStats(ctx context.Context, f notifyStatsQuery) ([]object, error) {
	db := s.gdb(ctx)
	hitsQ := applyNotifyFilters(
		db.Table("rule_hits AS rh").
			Joins("JOIN monitor_rules AS mr2 ON mr2.id = rh.rule_id").
			Where("mr2.owner_user_id = ?", f.owner),
		f, "rh.created_at", "mr2.platform", "", "",
	)
	pushesQ := applyNotifyFilters(
		db.Table("push_jobs AS pj").Where("pj.owner_user_id = ?", f.owner),
		f, "pj.created_at", "pj.platform", "pj.channel_config_id", "pj.target_chat",
	)
	mainQ := applyNotifyFilters(
		db.Table("monitor_rules AS mr").
			Joins("JOIN monitor_rule_destinations AS mrd ON mrd.rule_id = mr.id").
			Joins("JOIN push_targets AS pt ON pt.id = mrd.target_id").
			Where("mr.owner_user_id = ?", f.owner),
		f, "", "mr.platform", "pt.channel_config_id", "pt.chat_id",
	)
	if f.channelID != nil || f.chatID != "" {
		destFilter := applyNotifyFilters(
			db.Session(&gorm.Session{NewDB: true}).Model(&models.MonitorRuleDestination{}).
				Joins("JOIN push_targets AS pt2 ON pt2.id = monitor_rule_destinations.target_id").
				Select("1").
				Where("monitor_rule_destinations.rule_id = rh.rule_id"),
			f, "", "", "pt2.channel_config_id", "pt2.chat_id",
		)
		hitsQ = hitsQ.Where("EXISTS (?)", destFilter)
	}
	hitsSub := hitsQ.Select("rh.rule_id, COUNT(rh.id)::int AS hit_count").Group("rh.rule_id")
	pushesSub := pushesQ.Select(`pj.rule_id, pj.destination_id, COUNT(pj.id)::int AS push_count,
		COUNT(*) FILTER (WHERE pj.status = 'sent')::int AS sent_count,
		COUNT(*) FILTER (WHERE pj.status IN ('failed', 'dead'))::int AS failed_count,
		COUNT(*) FILTER (WHERE pj.status = 'dead')::int AS dead_count`).Group("pj.rule_id, pj.destination_id")

	mainQ = mainQ.
		Joins("LEFT JOIN (?) AS rhs ON rhs.rule_id = mr.id", hitsSub).
		Joins("LEFT JOIN (?) AS rps ON rps.rule_id = mr.id AND rps.destination_id = mrd.id", pushesSub).
		Select(`mr.id AS "ruleId", mrd.target_id AS "targetId", mr.platform,
			pt.channel_config_id AS "channelConfigId", pt.chat_id AS "chatId",
			mr.name AS "ruleName", mr.match_type AS "matchType", mr.enabled, mr.keywords,
			COALESCE(rhs.hit_count, 0)::int AS "hitCount",
			COALESCE(rps.push_count, 0)::int AS "pushCount",
			COALESCE(rps.sent_count, 0)::int AS "sentCount",
			COALESCE(rps.failed_count, 0)::int AS "failedCount",
			COALESCE(rps.dead_count, 0)::int AS "deadCount"`).
		Order("mr.created_at DESC, mr.id DESC")
	return gormRows(db, mainQ)
}

func (s *Server) keywordHitsBaseQuery(db *gorm.DB, f notifyStatsQuery) *gorm.DB {
	return applyNotifyFilters(
		db.Table("rule_hits AS rh").
			Joins("JOIN monitor_rules AS mr ON mr.id = rh.rule_id").
			Joins("JOIN monitor_rule_destinations AS mrd ON mrd.rule_id = mr.id").
			Joins("JOIN push_targets AS pt ON pt.id = mrd.target_id").
			Where("rh.matched_keyword <> '' AND mr.owner_user_id = ?", f.owner),
		f, "rh.created_at", "mr.platform", "pt.channel_config_id", "pt.chat_id",
	)
}

func (s *Server) queryKeywordStats(ctx context.Context, f notifyStatsQuery) ([]object, error) {
	db := s.gdb(ctx)
	pushSub := applyNotifyFilters(
		db.Table("push_jobs").
			Select("id, destination_id, status, unnest(rule_hit_ids) AS rule_hit_id").
			Where("owner_user_id = ?", f.owner),
		f, "created_at", "platform", "channel_config_id", "target_chat",
	)
	q := s.keywordHitsBaseQuery(db, f).
		Joins("LEFT JOIN (?) AS pj ON pj.destination_id = mrd.id AND pj.rule_hit_id = rh.id", pushSub).
		Select(`rh.matched_keyword AS keyword, mr.platform, pt.channel_config_id AS "channelConfigId",
		COUNT(DISTINCT rh.rule_id)::int AS "ruleCount",
		COUNT(DISTINCT rh.id)::int AS "hitCount",
		COUNT(DISTINCT CASE WHEN pj.status <> 'cancelled' THEN pj.id END)::int AS "pushCount",
		COUNT(DISTINCT CASE WHEN pj.status = 'sent' THEN pj.id END)::int AS "sentCount",
		COUNT(DISTINCT CASE WHEN pj.status IN ('failed', 'dead') THEN pj.id END)::int AS "failedCount",
		COUNT(DISTINCT CASE WHEN pj.status = 'dead' THEN pj.id END)::int AS "deadCount"`).
		Group("rh.matched_keyword, mr.platform, pt.channel_config_id").
		Order("COUNT(DISTINCT rh.id) DESC, rh.matched_keyword ASC")
	return gormRows(db, q)
}

func (s *Server) countKeywordBuckets(ctx context.Context, f notifyStatsQuery) (int, error) {
	db := s.gdb(ctx)
	sub := s.keywordHitsBaseQuery(db, f).
		Select("1").
		Group("rh.matched_keyword, mr.platform, pt.channel_config_id")
	var count int64
	err := db.Table("(?) AS kw_buckets", sub).Count(&count).Error
	return int(count), err
}

func buildNotifyOverview(chats, rules, keywords []object) (object, []object) {
	return buildNotifyOverviewWithKeywordCount(chats, rules, len(keywords))
}

func buildNotifyOverviewWithKeywordCount(chats, rules []object, keywordCount int) (object, []object) {
	type chBucket struct {
		platform        string
		channelConfigID int64
		pushCount       int64
		sentCount       int64
		failedCount     int64
		deadCount       int64
		chatCount       int64
		ruleIDs         map[int64]bool
	}
	buckets := map[string]*chBucket{}
	for _, row := range chats {
		p := txt(row["platform"])
		cid, _ := notifyIntVal(row["channelConfigId"])
		k := p + ":" + strconv.FormatInt(cid, 10)
		b := buckets[k]
		if b == nil {
			b = &chBucket{platform: p, channelConfigID: cid, ruleIDs: map[int64]bool{}}
			buckets[k] = b
		}
		v, _ := notifyIntVal(row["pushCount"])
		b.pushCount += v
		v, _ = notifyIntVal(row["sentCount"])
		b.sentCount += v
		v, _ = notifyIntVal(row["failedCount"])
		b.failedCount += v
		v, _ = notifyIntVal(row["deadCount"])
		b.deadCount += v
		b.chatCount++
	}
	uniqueRules := map[int64]object{}
	for _, row := range rules {
		rid, _ := notifyIntVal(row["ruleId"])
		uniqueRules[rid] = row
		p := txt(row["platform"])
		cid, _ := notifyIntVal(row["channelConfigId"])
		k := p + ":" + strconv.FormatInt(cid, 10)
		if b := buckets[k]; b != nil {
			b.ruleIDs[rid] = true
		}
	}
	// Compute channel hitCount from deduplicated rules per channel.
	sortedKeys := make([]string, 0, len(buckets))
	for k := range buckets {
		sortedKeys = append(sortedKeys, k)
	}
	sort.Slice(sortedKeys, func(i, j int) bool {
		a, b := buckets[sortedKeys[i]], buckets[sortedKeys[j]]
		if a.platform != b.platform {
			return a.platform < b.platform
		}
		return a.channelConfigID < b.channelConfigID
	})
	channels := make([]object, 0, len(sortedKeys))
	for _, k := range sortedKeys {
		b := buckets[k]
		var hitSum int64
		for rid := range b.ruleIDs {
			if r := uniqueRules[rid]; r != nil {
				hc, _ := notifyIntVal(r["hitCount"])
				hitSum += hc
			}
		}
		channels = append(channels, object{
			"platform":        b.platform,
			"channelConfigId": b.channelConfigID,
			"hitCount":        hitSum,
			"pushCount":       b.pushCount,
			"sentCount":       b.sentCount,
			"failedCount":     b.failedCount,
			"deadCount":       b.deadCount,
			"successRate":     notifyFloatSuccessRate(b.sentCount, b.pushCount),
			"chatCount":       b.chatCount,
			"ruleCount":       int64(len(b.ruleIDs)),
		})
	}

	var totHits, totPush, totSent, totFailed, totDead int64
	for _, r := range uniqueRules {
		hc, _ := notifyIntVal(r["hitCount"])
		totHits += hc
	}
	for _, row := range chats {
		v, _ := notifyIntVal(row["pushCount"])
		totPush += v
		v, _ = notifyIntVal(row["sentCount"])
		totSent += v
		v, _ = notifyIntVal(row["failedCount"])
		totFailed += v
		v, _ = notifyIntVal(row["deadCount"])
		totDead += v
	}
	totals := object{
		"platform":        "all",
		"channelConfigId": 0,
		"hitCount":        totHits,
		"pushCount":       totPush,
		"sentCount":       totSent,
		"failedCount":     totFailed,
		"deadCount":       totDead,
		"successRate":     notifyFloatSuccessRate(totSent, totPush),
		"channelCount":    len(channels),
		"chatCount":       len(chats),
		"ruleCount":       len(uniqueRules),
		"keywordCount":    keywordCount,
	}
	return totals, channels
}

func (s *Server) notifyStatsOverview(ctx context.Context, f notifyStatsQuery) (object, []object, error) {
	chats, err := s.queryChatStats(ctx, f)
	if err != nil {
		return nil, nil, err
	}
	rules, err := s.queryRuleStats(ctx, f)
	if err != nil {
		return nil, nil, err
	}
	keywordCount, err := s.countKeywordBuckets(ctx, f)
	if err != nil {
		return nil, nil, err
	}
	totals, channels := buildNotifyOverviewWithKeywordCount(chats, rules, keywordCount)
	return totals, channels, nil
}

func (s *Server) getNotifyOverview(r *request) (any, error) {
	f, err := parseAdminNotifyStatsQuery(r)
	if err != nil {
		return nil, err
	}
	totals, channels, err := s.notifyStatsOverview(r.Context(), f)
	if err != nil {
		return nil, err
	}
	db := s.gdb(r.Context())
	failQ := applyNotifyFilters(
		db.Model(&models.PushJob{}).Where("status IN ('failed', 'dead') AND owner_user_id = ?", f.owner),
		f, "created_at", "platform", "channel_config_id", "target_chat",
	).Select(`id, rule_id AS "ruleId", platform, channel_config_id AS "channelConfigId",
		target_chat AS "targetChat", status, attempts, last_error AS "lastError",
		created_at AS "createdAt", updated_at AS "updatedAt"`).
		Order("updated_at DESC, id DESC").
		Limit(20)
	failures, err := gormRows(db, failQ)
	if err != nil {
		return nil, err
	}
	return object{"totals": totals, "channels": channels, "failures": failures}, nil
}

func (s *Server) notifyStatsBuckets(r *request, queryFn func(context.Context, notifyStatsQuery) ([]object, error)) (any, error) {
	f, err := parseAdminNotifyStatsQuery(r)
	if err != nil {
		return nil, err
	}
	rows, err := queryFn(r.Context(), f)
	if err != nil {
		return nil, err
	}
	for _, row := range rows {
		sent, _ := notifyIntVal(row["sentCount"])
		push, _ := notifyIntVal(row["pushCount"])
		row["successRate"] = notifyFloatSuccessRate(sent, push)
	}
	return object{"buckets": rows}, nil
}

func (s *Server) getNotifyStatsByChat(r *request) (any, error) {
	return s.notifyStatsBuckets(r, s.queryChatStats)
}

func (s *Server) getNotifyStatsByRule(r *request) (any, error) {
	return s.notifyStatsBuckets(r, s.queryRuleStats)
}

func (s *Server) getNotifyStatsByKeyword(r *request) (any, error) {
	return s.notifyStatsBuckets(r, s.queryKeywordStats)
}

const adminPushJobSelect = `id, alert_event_id AS "alertEventId", platform, channel_config_id AS "channelConfigId",
		rule_id AS "ruleId", target_chat AS "targetChat", rule_hit_ids AS "ruleHitIds",
		alert_json AS "alertJson", template, status, attempts, next_retry_at AS "nextRetryAt",
		last_error AS "lastError", claimed_at AS "claimedAt", sent_at AS "sentAt",
		created_at AS "createdAt", updated_at AS "updatedAt", owner_user_id AS "ownerUserId",
		claim_token AS "claimToken", destination_id AS "destinationId"`

func (s *Server) listAdminPushJobs(r *request) (any, error) {
	f, err := parseAdminNotifyStatsQuery(r)
	if err != nil {
		return nil, err
	}
	db := s.gdb(r.Context())
	q := applyNotifyFilters(
		db.Model(&models.PushJob{}).Where("owner_user_id = ?", r.owner),
		notifyStatsQuery{platform: f.platform, channelID: f.channelID},
		"", "platform", "channel_config_id", "",
	)
	if status := r.q.Get("status"); status != "" {
		q = q.Where("status = ?", status)
	}
	limit := r.num("limit", 50)
	if limit <= 0 || limit > 500 {
		limit = 50
	}
	q = q.Select(adminPushJobSelect).
		Order("created_at DESC, id DESC").
		Limit(limit)
	rows, err := gormRows(db, q)
	if err != nil {
		return nil, err
	}
	return object{"jobs": rows}, nil
}

func isRetryablePushJobStatus(status string) bool {
	return status == "failed" || status == "dead"
}

func (s *Server) retryAdminPushJob(r *request) (any, error) {
	id, err := parseNotifyPathID(r, "invalid push job id")
	if err != nil {
		return nil, err
	}
	var (
		notFound       bool
		conflictStatus string
		updatedJob     object
	)
	txErr := s.txGorm(r.Context(), func(tx *gorm.DB) error {
		now, err := dbNowEpoch(r.Context(), tx)
		if err != nil {
			return err
		}
		var current models.PushJob
		err = tx.Clauses(clause.Locking{Strength: "UPDATE"}).
			Where("id = ? AND owner_user_id = ?", id, r.owner).
			Take(&current).Error
		if isNotFound(err) {
			notFound = true
			return nil
		}
		if err != nil {
			return err
		}
		if !isRetryablePushJobStatus(current.Status) {
			conflictStatus = current.Status
			return nil
		}
		if err := tx.Model(&models.PushJob{}).
			Where("id = ? AND owner_user_id = ?", id, r.owner).
			Updates(map[string]any{
				"status":        "queued",
				"attempts":      0,
				"last_error":    nil,
				"claimed_at":    nil,
				"claim_token":   nil,
				"next_retry_at": now,
				"updated_at":    now,
			}).Error; err != nil {
			return err
		}
		s.logNotifyActivity(r.Context(), tx, r.owner, "delivery", "push_job_retried", current.Platform, int64(current.ChannelConfigID), current.TargetChat, object{
			"jobId":          id,
			"previousStatus": current.Status,
		})
		updatedJob, err = gormRow(tx, tx.Model(&models.PushJob{}).
			Where("id = ? AND owner_user_id = ?", id, r.owner).
			Select(adminPushJobSelect))
		return err
	})
	if txErr != nil {
		return nil, txErr
	}
	if notFound {
		return nil, apiError{404, "PUSH_JOB_NOT_FOUND", "推送任务不存在"}
	}
	if conflictStatus != "" {
		return nil, apiError{409, "PUSH_JOB_NOT_RETRYABLE", fmt.Sprintf("仅失败或死信状态的推送任务可重试（当前状态：%s）", conflictStatus)}
	}
	pgnotify.Notify(r.Context(), s.gdb(r.Context()), pgnotify.ChannelPushJobs)
	return object{"ok": true, "job": updatedJob}, nil
}

func (s *Server) listAdminActivityLogs(r *request) (any, error) {
	f, err := parseAdminNotifyStatsQuery(r)
	if err != nil {
		return nil, err
	}
	db := s.gdb(r.Context())
	q := applyNotifyFilters(
		db.Model(&models.ActivityLog{}).Where("owner_user_id = ?", r.owner),
		f, "created_at", "platform", "channel_config_id", "chat_id",
	)
	if kind := r.q.Get("kind"); kind != "" {
		q = q.Where("kind = ?", kind)
	}
	limit := r.num("limit", 100)
	if limit <= 0 || limit > 500 {
		limit = 100
	}
	q = q.Select(`id, kind, platform, channel_config_id AS "channelConfigId", chat_id AS "chatId",
		user_id AS "userId", action, detail_json AS "detailJson", created_at AS "createdAt", owner_user_id AS "ownerUserId"`).
		Order("created_at DESC, id DESC").
		Limit(limit)
	rows, err := gormRows(db, q)
	if err != nil {
		return nil, err
	}
	return object{"logs": rows}, nil
}

func (s *Server) parseExternalNotificationFilters(r *request) (notifyStatsQuery, error) {
	var f notifyStatsQuery
	f.owner = r.owner
	f.platform = r.q.Get("platform")
	if r.q.Has("channelId") {
		if f.platform == "" {
			return f, apiError{400, "PLATFORM_REQUIRED", "platform is required with channelId"}
		}
		cid := int64(r.num("channelId", 0))
		owned, err := s.hasOwnedNotificationChannel(r.Context(), r.owner, f.platform, cid)
		if err != nil {
			return f, err
		}
		if !owned {
			return f, apiError{404, "NOTIFICATION_CHANNEL_NOT_FOUND", "Notification channel not found"}
		}
		f.channelID = &cid
	}
	now, err := s.currentEpoch(r.Context())
	if err != nil {
		return f, err
	}
	toVal := now
	if r.q.Has("to") {
		toVal = int64(r.num("to", 0))
	}
	fromVal := toVal - 86400
	if fromVal < 0 {
		fromVal = 0
	}
	if r.q.Has("from") {
		fromVal = int64(r.num("from", 0))
	}
	if fromVal > toVal || (toVal-fromVal) > notifyDiagnosticsMaxS {
		return f, apiError{400, "INVALID_RANGE", "from/to must be ordered epoch seconds spanning at most 31 days"}
	}
	f.from = &fromVal
	f.to = &toVal
	return f, nil
}

func (s *Server) getExternalNotificationChannels(r *request) (any, error) {
	now, err := s.currentEpoch(r.Context())
	if err != nil {
		return nil, err
	}
	db := s.gdb(r.Context())
	platformFilter := r.q.Get("platform")
	var channels []object

	if platformFilter == "" || platformFilter == "telegram" {
		q := db.Table("telegram_bots AS b").
			Joins("JOIN notification_channels AS c ON c.platform = 'telegram' AND c.channel_config_id = b.id AND c.owner_user_id = b.owner_user_id").
			Joins("LEFT JOIN worker_heartbeats AS h ON h.worker_key = 'telegram-bot:' || b.id::text AND h.owner = b.owner_user_id").
			Where("b.owner_user_id = ? AND c.deleted_at IS NULL", r.owner).
			Select(`b.id, 'telegram' AS platform, b.label, (b.enabled = 1) AS enabled,
				(b.bot_token <> '') AS "credentialConfigured",
				(LOWER(TRIM(b.proxy_type)) NOT IN ('', 'none') AND TRIM(b.proxy_host) <> '') AS "proxyConfigured",
				h.session_status AS "hbStatus", h.last_beat_at AS "lastBeatAt", h.last_poll_ok_at AS "lastPollOkAt",
				h.counters_json AS "hbCounters"`).
			Order("b.created_at ASC")
		rows, err := gormRows(db, q)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			enabled, _ := row["enabled"].(bool)
			hb := extractHeartbeatState(enabled, txt(row["hbStatus"]), row["lastBeatAt"], row["hbCounters"], now)
			var nextRetryAt any
			if nr, ok := notifyIntVal(hb.nextRetryRaw); ok && nr > 0 {
				if nr >= 1_000_000_000_000 {
					nr /= 1000
				}
				nextRetryAt = nr
			}
			channels = append(channels, object{
				"id":                   row["id"],
				"platform":             "telegram",
				"label":                row["label"],
				"enabled":              enabled,
				"credentialConfigured": row["credentialConfigured"],
				"proxyConfigured":      row["proxyConfigured"],
				"pollerState":          hb.pollerState,
				"lastBeatAt":           row["lastBeatAt"],
				"lastPollOkAt":         row["lastPollOkAt"],
				"consecutiveFailures":  hb.consecutiveFailures,
				"nextRetryAt":          nextRetryAt,
			})
		}
	}

	if platformFilter == "" || platformFilter == "discord" {
		q := db.Table("discord_configs AS d").
			Joins("JOIN notification_channels AS c ON c.platform = 'discord' AND c.channel_config_id = d.id AND c.owner_user_id = d.owner_user_id").
			Where("d.owner_user_id = ? AND c.deleted_at IS NULL", r.owner).
			Select(`d.id, 'discord' AS platform, d.label, (d.enabled = 1) AS enabled,
				(d.bot_token <> '') AS "credentialConfigured",
				(LOWER(TRIM(d.proxy_type)) NOT IN ('', 'none') AND TRIM(d.proxy_host) <> '') AS "proxyConfigured"`).
			Order("d.created_at ASC")
		rows, err := gormRows(db, q)
		if err != nil {
			return nil, err
		}
		for _, row := range rows {
			enabled, _ := row["enabled"].(bool)
			pollerState := "disabled"
			if enabled {
				pollerState = "unknown"
			}
			channels = append(channels, object{
				"id":                   row["id"],
				"platform":             "discord",
				"label":                row["label"],
				"enabled":              enabled,
				"credentialConfigured": row["credentialConfigured"],
				"proxyConfigured":      row["proxyConfigured"],
				"pollerState":          pollerState,
				"lastBeatAt":           nil,
				"lastPollOkAt":         nil,
				"consecutiveFailures":  0,
				"nextRetryAt":          nil,
			})
		}
	}

	sort.Slice(channels, func(i, j int) bool {
		pi, pj := txt(channels[i]["platform"]), txt(channels[j]["platform"])
		if pi != pj {
			return pi < pj
		}
		ii, _ := notifyIntVal(channels[i]["id"])
		ij, _ := notifyIntVal(channels[j]["id"])
		return ii < ij
	})
	limit := r.num("limit", 20)
	if limit <= 0 {
		limit = 20
	}
	offset := r.num("offset", 0)
	if offset < 0 {
		offset = 0
	}
	var window []object
	if offset < len(channels) {
		end := min(offset+limit+1, len(channels))
		window = channels[offset:end]
	} else {
		window = []object{}
	}
	page := monitorPage(r, "channels", window)
	page["now"] = now
	return page, nil
}

func (s *Server) getExternalNotificationStats(r *request) (any, error) {
	f, err := s.parseExternalNotificationFilters(r)
	if err != nil {
		return nil, err
	}
	totals, channels, err := s.notifyStatsOverview(r.Context(), f)
	if err != nil {
		return nil, err
	}
	if pc, _ := notifyIntVal(totals["pushCount"]); pc == 0 {
		totals["successRate"] = nil
	}
	truncated := len(channels) > 100
	if truncated {
		channels = channels[:100]
	}
	for _, ch := range channels {
		if pc, _ := notifyIntVal(ch["pushCount"]); pc == 0 {
			ch["successRate"] = nil
		}
	}
	return object{
		"from":              *f.from,
		"to":                *f.to,
		"totals":            totals,
		"channels":          channels,
		"channelsTruncated": truncated,
	}, nil
}

func (s *Server) getExternalNotificationPushJobs(r *request) (any, error) {
	f, err := s.parseExternalNotificationFilters(r)
	if err != nil {
		return nil, err
	}
	limit := r.num("limit", 20)
	if limit <= 0 {
		limit = 20
	}
	offset := r.num("offset", 0)
	if offset < 0 {
		offset = 0
	}
	db := s.gdb(r.Context())
	q := applyNotifyFilters(
		db.Model(&models.PushJob{}).Where("owner_user_id = ?", f.owner),
		f, "created_at", "platform", "channel_config_id", "",
	)
	if status := r.q.Get("status"); status != "" {
		q = q.Where("status = ?", status)
	}
	type extJobRow struct {
		ID              int64   `gorm:"column:id"`
		RuleID          *int64  `gorm:"column:rule_id"`
		DestinationID   *int64  `gorm:"column:destination_id"`
		Platform        string  `gorm:"column:platform"`
		ChannelConfigID int64   `gorm:"column:channel_config_id"`
		TargetChat      string  `gorm:"column:target_chat"`
		Status          string  `gorm:"column:status"`
		Attempts        int64   `gorm:"column:attempts"`
		CreatedAt       int64   `gorm:"column:created_at"`
		UpdatedAt       int64   `gorm:"column:updated_at"`
		SentAt          *int64  `gorm:"column:sent_at"`
		LastError       *string `gorm:"column:last_error"`
	}
	var scanned []extJobRow
	err = q.Select("id, rule_id, destination_id, platform, channel_config_id, target_chat, status, attempts, created_at, updated_at, sent_at, last_error").
		Order("created_at DESC, id DESC").
		Limit(limit + 1).
		Offset(offset).
		Scan(&scanned).Error
	if err != nil {
		return nil, err
	}
	jobs := make([]object, 0, len(scanned))
	for _, row := range scanned {
		var le sql.NullString
		if row.LastError != nil {
			le = sql.NullString{String: *row.LastError, Valid: true}
		}
		jobs = append(jobs, object{
			"id":              row.ID,
			"ruleId":          row.RuleID,
			"destinationId":   row.DestinationID,
			"platform":        row.Platform,
			"channelConfigId": row.ChannelConfigID,
			"targetChat":      row.TargetChat,
			"status":          row.Status,
			"attempts":        row.Attempts,
			"createdAt":       row.CreatedAt,
			"updatedAt":       row.UpdatedAt,
			"sentAt":          row.SentAt,
			"failureCategory": failureCategory(le),
		})
	}
	page := monitorPage(r, "jobs", jobs)
	page["from"] = *f.from
	page["to"] = *f.to
	return page, nil
}
