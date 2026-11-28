package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"strconv"
	"strings"
	"time"

	"github.com/google/uuid"
	"google.golang.org/grpc"
	"gorm.io/gorm"
	"gorm.io/gorm/clause"

	"weibogroup/internal/models"
)

type worker struct {
	analysis  grpc.ClientConnInterface
	db        *gorm.DB
	zone      *time.Location
	publicURL *url.URL
}

type job struct {
	id                                int64
	channel, attempts, next           int
	owner, chat, token, raw, template string
	reply                             int64
	account, group                    string
}

type queue struct {
	platform    string
	table       string
	limit       int
	publication bool
}

var pushes = queue{platform: "telegram", table: "push_jobs", limit: 50, publication: false}
var publications = queue{platform: "telegram", table: "ai_job_publications", limit: 20, publication: true}
var discordPushes = queue{platform: "discord", table: "push_jobs", limit: 50, publication: false}

type enabledBotRow struct {
	ID            int    `gorm:"column:id"`
	Owner         string `gorm:"column:owner_user_id"`
	Label         string `gorm:"column:label"`
	Token         string `gorm:"column:bot_token"`
	ApplicationID string `gorm:"column:application_id"`
	Root          string `gorm:"column:root"`
	Locale        string `gorm:"column:locale"`
	ProxyType     string `gorm:"column:proxy_type"`
	Host          string `gorm:"column:proxy_host"`
	Port          int    `gorm:"column:proxy_port"`
	User          string `gorm:"column:proxy_username"`
	Password      string `gorm:"column:proxy_password"`
}

func (r enabledBotRow) toBot(platform string) bot {
	return bot{
		ID:            r.ID,
		Platform:      platform,
		Owner:         r.Owner,
		Label:         r.Label,
		Token:         r.Token,
		ApplicationID: r.ApplicationID,
		Root:          r.Root,
		Locale:        r.Locale,
		ProxyType:     r.ProxyType,
		Host:          r.Host,
		Port:          r.Port,
		User:          r.User,
		Password:      r.Password,
	}
}

func enabledBotsQuery(db *gorm.DB, platform string) *gorm.DB {
	if platform == "discord" {
		return db.Table("discord_configs AS d").
			Select("d.id, d.owner_user_id, d.label, d.bot_token, d.application_id, d.api_base AS root, n.locale, d.proxy_type, d.proxy_host, d.proxy_port, d.proxy_username, d.proxy_password").
			Joins("JOIN notification_channels AS n ON n.platform = ? AND n.channel_config_id = d.id AND n.owner_user_id = d.owner_user_id", "discord").
			Where("d.enabled = 1 AND n.enabled = 1 AND n.deleted_at IS NULL")
	}
	return db.Table("telegram_bots AS b").
		Select("b.id, b.owner_user_id, b.label, b.bot_token, '' AS application_id, b.api_root AS root, n.locale, b.proxy_type, b.proxy_host, b.proxy_port, b.proxy_username, b.proxy_password").
		Joins("JOIN notification_channels AS n ON n.platform = ? AND n.channel_config_id = b.id AND n.owner_user_id = b.owner_user_id", "telegram").
		Where("b.enabled = 1 AND n.enabled = 1 AND n.deleted_at IS NULL")
}

func listEnabledBots(ctx context.Context, db *gorm.DB, platform string) ([]bot, error) {
	orderCol := "b.id ASC"
	if platform == "discord" {
		orderCol = "d.id ASC"
	}
	var rows []enabledBotRow
	if err := enabledBotsQuery(db.WithContext(ctx), platform).Order(orderCol).Scan(&rows).Error; err != nil {
		return nil, err
	}
	out := make([]bot, len(rows))
	for i, r := range rows {
		out[i] = r.toBot(platform)
	}
	return out, nil
}

func findEnabledBot(ctx context.Context, db *gorm.DB, platform string, id int, owner, token string) (bot, bool, error) {
	q := enabledBotsQuery(db.WithContext(ctx), platform)
	if platform == "discord" {
		q = q.Where("d.id = ? AND d.owner_user_id = ?", id, owner)
		if token != "" {
			q = q.Where("d.bot_token = ?", token)
		}
	} else {
		q = q.Where("b.id = ? AND b.owner_user_id = ?", id, owner)
		if token != "" {
			q = q.Where("b.bot_token = ?", token)
		}
	}
	var row enabledBotRow
	res := q.Limit(1).Scan(&row)
	if res.Error != nil {
		return bot{}, false, res.Error
	}
	if res.RowsAffected == 0 {
		return bot{}, false, nil
	}
	return row.toBot(platform), true, nil
}

func activeChannelSubquery(db *gorm.DB, platform, outerTable string) *gorm.DB {
	return db.Model(&models.NotificationChannel{}).
		Select("1").
		Where("notification_channels.platform = ? AND notification_channels.channel_config_id = "+outerTable+".channel_config_id AND notification_channels.owner_user_id = "+outerTable+".owner_user_id AND notification_channels.enabled = 1 AND notification_channels.deleted_at IS NULL", platform)
}

func (w *worker) drain(ctx context.Context, q queue) error {
	platform := q.platform
	if platform == "" {
		platform = "telegram"
	}
	staleStatus := "cancelled"
	if q.publication {
		staleStatus = "dead"
	}
	activeSub := activeChannelSubquery(w.db, platform, q.table)
	if err := w.db.WithContext(ctx).Table(q.table).
		Where("platform = ? AND status = ? AND claimed_at <= extract(epoch from now())::int - 900", platform, "delivering").
		Where("NOT EXISTS (?)", activeSub).
		Updates(map[string]any{
			"status":      staleStatus,
			"claim_token": nil,
			"claimed_at":  nil,
			"updated_at":  models.NowEpochExpr(),
			"last_error":  "notification channel unavailable after delivery timeout",
		}).Error; err != nil {
		return err
	}

	// Claim only one at a time: a stalled provider cannot exhaust the leases of
	// a batch of jobs that have not yet reached the delivery fence.
	for i := 0; i < q.limit; i++ {
		j, ok, err := w.claimOne(ctx, q, platform)
		if err != nil || !ok {
			return err
		}
		// Stop claiming on shutdown, but allow an acknowledged external send to
		// finish recording its result before the database pool closes.
		deliveryCtx, cancel := context.WithCancel(context.WithoutCancel(ctx))
		stop := context.AfterFunc(ctx, func() { time.AfterFunc(60*time.Second, cancel) })
		err = w.deliver(deliveryCtx, q, j)
		stop()
		cancel()
		if err != nil {
			return err
		}
	}
	return nil
}

func (w *worker) claimOne(ctx context.Context, q queue, platform string) (job, bool, error) {
	var claimed job
	var found bool
	err := w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		token := uuid.NewString()
		if !q.publication {
			var pj models.PushJob
			activeSub := activeChannelSubquery(tx, platform, "push_jobs")
			res := tx.Model(&models.PushJob{}).
				Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
				Where("platform = ?", platform).
				Where("EXISTS (?)", activeSub).
				Where("(status IN (?, ?) AND coalesce(next_retry_at, 0) <= extract(epoch from now())::int) OR (status IN (?, ?) AND claimed_at <= extract(epoch from now())::int - 900)",
					"queued", "failed", "sending", "delivering").
				Order("created_at ASC, id ASC").
				Limit(1).
				Find(&pj)
			if res.Error != nil || res.RowsAffected == 0 {
				return res.Error
			}
			if err := tx.Model(&models.PushJob{}).Where("id = ?", pj.ID).Updates(map[string]any{
				"status":      "sending",
				"claim_token": token,
				"claimed_at":  models.NowEpochExpr(),
			}).Error; err != nil {
				return err
			}
			tpl := ""
			if pj.Template != nil {
				tpl = *pj.Template
			}
			claimed = job{
				id:       pj.ID,
				owner:    pj.OwnerUserID,
				channel:  pj.ChannelConfigID,
				chat:     pj.TargetChat,
				token:    token,
				attempts: pj.Attempts,
				raw:      pj.AlertJSON,
				template: tpl,
			}
			found = true
			return nil
		}

		// AI job publication claim
		var pub models.AIJobPublication
		activeSub := activeChannelSubquery(tx, platform, "ai_job_publications")
		readySub := tx.Model(&models.AIAnalysisJob{}).
			Select("1").
			Where("ai_analysis_jobs.id = ai_job_publications.job_id AND ai_analysis_jobs.owner_user_id = ai_job_publications.owner_user_id AND ai_analysis_jobs.status IN (?, ?)", "succeeded", "failed")
		res := tx.Model(&models.AIJobPublication{}).
			Clauses(clause.Locking{Strength: "UPDATE", Options: "SKIP LOCKED"}).
			Where("platform = ?", platform).
			Where("EXISTS (?)", activeSub).
			Where("EXISTS (?)", readySub).
			Where("(status IN (?, ?) AND coalesce(next_retry_at, 0) <= extract(epoch from now())::int) OR (status IN (?, ?) AND claimed_at <= extract(epoch from now())::int - 900)",
				"queued", "failed", "sending", "delivering").
			Order("created_at ASC, id ASC").
			Limit(1).
			Find(&pub)
		if res.Error != nil || res.RowsAffected == 0 {
			return res.Error
		}
		if err := tx.Model(&models.AIJobPublication{}).Where("id = ?", pub.ID).Updates(map[string]any{
			"status":      "sending",
			"claim_token": token,
			"claimed_at":  models.NowEpochExpr(),
			"attempts":    gorm.Expr("attempts + 1"),
		}).Error; err != nil {
			return err
		}
		var aj models.AIAnalysisJob
		if err := tx.Model(&models.AIAnalysisJob{}).
			Where("id = ? AND owner_user_id = ?", pub.JobID, pub.OwnerUserID).
			Take(&aj).Error; err != nil {
			return err
		}
		body := "AI 分析已完成，但没有返回内容。"
		if aj.Status == "succeeded" {
			if aj.Content != nil && *aj.Content != "" {
				body = *aj.Content
			}
		} else {
			reason := "未知错误"
			if aj.Error != nil && *aj.Error != "" {
				reason = *aj.Error
			} else if aj.ErrorCode != nil && *aj.ErrorCode != "" {
				reason = *aj.ErrorCode
			}
			body = "AI 分析失败：" + reason
		}
		var replyID int64
		if pub.ReplyToMessageID != nil {
			replyID, _ = strconv.ParseInt(*pub.ReplyToMessageID, 10, 64)
		}
		claimed = job{
			id:       pub.ID,
			owner:    pub.OwnerUserID,
			channel:  pub.ChannelConfigID,
			chat:     pub.TargetChat,
			token:    token,
			attempts: pub.Attempts + 1,
			next:     pub.NextChunkIndex,
			reply:    replyID,
			account:  aj.AccountID,
			group:    aj.GroupID,
			raw:      body,
		}
		found = true
		return nil
	})
	return claimed, found, err
}

func (w *worker) deliver(ctx context.Context, q queue, j job) error {
	platform := q.platform
	if platform == "" {
		platform = "telegram"
	}
	var b bot
	var proceeded bool
	err := w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		if err := tx.Exec("SELECT pg_advisory_xact_lock(hashtext(?), ?::int)", platform, j.channel).Error; err != nil {
			return err
		}
		activeSub := activeChannelSubquery(tx, platform, q.table)
		res := tx.Table(q.table).
			Where("id = ? AND claim_token = ? AND status = ?", j.id, j.token, "sending").
			Where("EXISTS (?)", activeSub).
			Updates(map[string]any{
				"status":     "delivering",
				"updated_at": models.NowEpochExpr(),
			})
		if res.Error != nil || res.RowsAffected == 0 {
			return res.Error
		}
		foundBot, _, err := findEnabledBot(ctx, tx, platform, j.channel, j.owner, "")
		if err != nil {
			return err
		}
		b = foundBot
		proceeded = true
		return nil
	})
	if err != nil || !proceeded {
		return err
	}
	if platform == "discord" {
		return w.deliverDiscord(ctx, q, j, b)
	}
	c := newClient(b)
	defer c.http.CloseIdleConnections()
	var sendErr error
	if b.Token == "" {
		sendErr = &apiError{404, "bot not found or disabled", 0}
	} else if q.publication {
		chunks := publicationChunks(j.raw)
		for i := j.next; i < len(chunks); i++ {
			text := citationHTML(chunks[i], w.publicURL, j.account, j.group)
			if len(chunks) > 1 {
				text = fmt.Sprintf("<b>%d/%d</b>\n%s", i+1, len(chunks), text)
			}
			var reply int64
			if i == 0 {
				reply = j.reply
			}
			if sendErr = c.html(ctx, j.chat, text, reply); sendErr != nil {
				break
			}
			res := w.db.WithContext(ctx).Model(&models.AIJobPublication{}).
				Where("id = ? AND claim_token = ? AND status = ? AND next_chunk_index = ?", j.id, j.token, "delivering", i).
				Updates(map[string]any{
					"next_chunk_index": i + 1,
					"updated_at":       models.NowEpochExpr(),
					"claimed_at":       models.NowEpochExpr(),
				})
			if res.Error != nil || res.RowsAffected == 0 {
				return res.Error
			}
		}
	} else {
		text, err := renderAlert(j.raw, j.template, b.Locale, w.zone)
		if err != nil {
			sendErr = &apiError{400, err.Error(), 0}
		} else {
			sendErr = c.html(ctx, j.chat, text, 0)
		}
	}
	if ctx.Err() != nil {
		return ctx.Err()
	}
	applied, err := w.finish(ctx, q, j, sendErr)
	if err == nil && applied && sendErr == nil && !q.publication {
		var chat struct {
			Type, Username, Title string
			First                 string `json:"first_name"`
			Last                  string `json:"last_name"`
		}
		if c.call(ctx, "getChat", params{"chat_id": j.chat}, &chat) == nil {
			if chat.Type == "private" {
				chat.Type = "user"
			} else if chat.Type == "supergroup" {
				chat.Type = "group"
			}
			if chat.Username != "" {
				chat.Username = "@" + strings.TrimPrefix(chat.Username, "@")
			}
			if chat.Title == "" {
				chat.Title = strings.TrimSpace(chat.First + " " + chat.Last)
			}
			if chat.Title == "" {
				chat.Title = chat.Username
			}
			if dbErr := w.db.WithContext(ctx).Model(&models.PushTarget{}).
				Where("platform = ? AND channel_config_id = ? AND chat_id = ? AND owner_user_id = ?", "telegram", j.channel, j.chat, j.owner).
				Updates(map[string]any{
					"chat_type":    chat.Type,
					"display_name": chat.Title,
					"username":     chat.Username,
					"updated_at":   models.NowEpochExpr(),
				}).Error; dbErr != nil {
				slog.Warn("Telegram target metadata update failed")
			}
		}
	}
	return err
}

func (w *worker) finish(ctx context.Context, q queue, j job, sendErr error) (bool, error) {
	platform := q.platform
	if platform == "" {
		platform = "telegram"
	}
	var applied bool
	err := w.db.WithContext(ctx).Transaction(func(tx *gorm.DB) error {
		state := "sent"
		updates := map[string]any{
			"status":        state,
			"claim_token":   nil,
			"claimed_at":    nil,
			"updated_at":    models.NowEpochExpr(),
			"sent_at":       models.NowEpochExpr(),
			"next_retry_at": nil,
			"last_error":    nil,
		}
		code, delay := 0, 0
		if sendErr != nil {
			var ae *apiError
			if errors.As(sendErr, &ae) {
				code = ae.Code
			}
			state = "failed"
			if code == 400 || code == 401 || code == 403 || code == 404 {
				state = "dead"
			}
			updates = map[string]any{
				"status":        state,
				"claim_token":   nil,
				"claimed_at":    nil,
				"updated_at":    models.NowEpochExpr(),
				"last_error":    truncate(sendErr.Error(), 500),
				"next_retry_at": nil,
			}
			if state == "failed" {
				delay = 30
				if !q.publication {
					delay = min(5<<min(j.attempts, 6), 300)
					if code == 429 {
						delay = min(30*(j.attempts+1), 300)
						if ae != nil && ae.RetryAfter > 0 {
							delay = min(max(ae.RetryAfter, 1), 300)
						}
					}
					updates["attempts"] = gorm.Expr("attempts + 1")
				}
				updates["next_retry_at"] = gorm.Expr("extract(epoch from now())::int + ?", delay)
			}
		}
		res := tx.Table(q.table).
			Where("id = ? AND claim_token = ? AND status = ?", j.id, j.token, "delivering").
			Updates(updates)
		if res.Error != nil || res.RowsAffected == 0 {
			return res.Error
		}
		applied = true
		if !q.publication && sendErr != nil {
			detail := map[string]any{"jobId": j.id}
			if code != 0 {
				detail["errorCode"] = code
			}
			if delay != 0 {
				detail["retryInSec"] = delay
			}
			detailBytes, _ := json.Marshal(detail)
			if err := tx.Create(&models.ActivityLog{
				OwnerUserID:     j.owner,
				Kind:            "delivery",
				Platform:        platform,
				ChannelConfigID: j.channel,
				ChatID:          j.chat,
				Action:          "push." + state,
				DetailJSON:      string(detailBytes),
				CreatedAt:       time.Now().Unix(),
			}).Error; err != nil {
				return err
			}
		}
		return nil
	})
	return applied, err
}
