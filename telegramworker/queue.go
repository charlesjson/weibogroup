package main

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"google.golang.org/grpc"
	"log/slog"
	"net/url"
	"strings"
	"time"
)

type worker struct {
	analysis  grpc.ClientConnInterface
	db        *sql.DB
	zone      *time.Location
	publicURL *url.URL
}
type job struct {
	id                                string
	channel, attempts, next           int
	owner, chat, token, raw, template string
	reply                             int64
	account, group                    string
}
type queue struct {
	table, join, ready, fields string
	limit                      int
	publication                bool
}

var pushes = queue{"push_jobs", "", "TRUE", "q.alert_json,coalesce(q.template,'')", 50, false}
var publications = queue{"ai_job_publications", "JOIN ai_analysis_jobs a ON a.id=q.job_id AND a.owner_user_id=q.owner_user_id", "a.status IN ('succeeded','failed')", "q.next_chunk_index,coalesce(q.reply_to_message_id,'0'),a.account_id,a.group_id,case when a.status='succeeded' then coalesce(nullif(a.content,''),'AI 分析已完成，但没有返回内容。') else 'AI 分析失败：'||coalesce(nullif(a.error,''),nullif(a.error_code,''),'未知错误') end", 20, true}

const activeChannel = `EXISTS (SELECT 1 FROM notification_channels n WHERE n.platform='telegram' AND n.channel_config_id=q.channel_config_id AND n.owner_user_id=q.owner_user_id AND n.enabled=1 AND n.deleted_at IS NULL)`
const epoch = `extract(epoch from now())::int`

func (w *worker) drain(ctx context.Context, q queue) error {
	stale := "cancelled"
	attempt := ""
	if q.publication {
		stale = "dead"
		attempt = ", attempts=q.attempts+1"
	}
	_, err := w.db.ExecContext(ctx, `UPDATE `+q.table+` q SET status=$1,claim_token=NULL,claimed_at=NULL,updated_at=`+epoch+`,last_error='notification channel unavailable after delivery timeout' WHERE platform='telegram' AND status='delivering' AND claimed_at<=`+epoch+`-900 AND NOT `+activeChannel, stale)
	if err != nil {
		return err
	}
	// Claim only one at a time: a stalled provider cannot exhaust the leases of
	// a batch of jobs that have not yet reached the delivery fence.
	for i := 0; i < q.limit; i++ {
		j := job{}
		var fields = []any{&j.id, &j.owner, &j.channel, &j.chat, &j.token, &j.attempts}
		if q.publication {
			fields = append(fields, &j.next, &j.reply, &j.account, &j.group, &j.raw)
		} else {
			fields = append(fields, &j.raw, &j.template)
		}
		err = w.db.QueryRowContext(ctx, `WITH candidate AS MATERIALIZED (SELECT q.id FROM `+q.table+` q `+q.join+` WHERE q.platform='telegram' AND `+activeChannel+` AND `+q.ready+` AND
			((q.status IN ('queued','failed') AND coalesce(q.next_retry_at,0)<=`+epoch+`) OR (q.status IN ('sending','delivering') AND q.claimed_at<=`+epoch+`-900))
			ORDER BY q.created_at,q.id LIMIT 1 FOR UPDATE OF q SKIP LOCKED),
			claimed AS (UPDATE `+q.table+` q SET status='sending',claim_token=gen_random_uuid()::text,claimed_at=`+epoch+attempt+` FROM candidate c WHERE c.id=q.id RETURNING q.*)
			SELECT q.id,q.owner_user_id,q.channel_config_id,q.target_chat,q.claim_token,q.attempts,`+q.fields+` FROM claimed q `+q.join).Scan(fields...)
		if errors.Is(err, sql.ErrNoRows) {
			return nil
		}
		if err != nil {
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

const botSelect = `SELECT b.id,b.owner_user_id,b.label,b.bot_token,b.api_root,n.locale,b.proxy_type,b.proxy_host,b.proxy_port,b.proxy_username,b.proxy_password
 FROM telegram_bots b JOIN notification_channels n ON n.platform='telegram' AND n.channel_config_id=b.id AND n.owner_user_id=b.owner_user_id WHERE b.enabled=1 AND n.enabled=1 AND n.deleted_at IS NULL`

func scanBot(row interface{ Scan(...any) error }) (bot, error) {
	var b bot
	err := row.Scan(&b.ID, &b.Owner, &b.Label, &b.Token, &b.Root, &b.Locale, &b.ProxyType, &b.Host, &b.Port, &b.User, &b.Password)
	return b, err
}
func (w *worker) deliver(ctx context.Context, q queue, j job) error {
	tx, err := w.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	if _, err = tx.ExecContext(ctx, "SELECT pg_advisory_xact_lock(hashtext('telegram'),$1::int)", j.channel); err != nil {
		return err
	}
	res, err := tx.ExecContext(ctx, "UPDATE "+q.table+" q SET status='delivering',updated_at="+epoch+" WHERE id=$1 AND claim_token=$2 AND status='sending' AND "+activeChannel, j.id, j.token)
	if err != nil {
		return err
	}
	n, err := res.RowsAffected()
	if n == 0 || err != nil {
		return err
	}
	b, err := scanBot(tx.QueryRowContext(ctx, botSelect+" AND b.id=$1 AND b.owner_user_id=$2", j.channel, j.owner))
	if err != nil && !errors.Is(err, sql.ErrNoRows) {
		return err
	}
	if err = tx.Commit(); err != nil {
		return err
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
			res, err = w.db.ExecContext(ctx, `UPDATE ai_job_publications SET next_chunk_index=$3,updated_at=`+epoch+`,claimed_at=`+epoch+` WHERE id=$1 AND claim_token=$2 AND status='delivering' AND next_chunk_index=$3::int-1`, j.id, j.token, i+1)
			if err != nil {
				return err
			}
			n, err = res.RowsAffected()
			if n == 0 || err != nil {
				return err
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
			if _, err := w.db.ExecContext(ctx, "UPDATE push_targets SET chat_type=$1,display_name=$2,username=$3,updated_at="+epoch+" WHERE platform='telegram' AND channel_config_id=$4 AND chat_id=$5 AND owner_user_id=$6", chat.Type, chat.Title, chat.Username, j.channel, j.chat, j.owner); err != nil {
				slog.Warn("Telegram target metadata update failed")
			}
		}
	}
	return err
}
func (w *worker) finish(ctx context.Context, q queue, j job, sendErr error) (bool, error) {
	tx, err := w.db.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	state := "sent"
	set := ",sent_at=" + epoch + ",next_retry_at=NULL,last_error=NULL"
	var args = []any{j.id, j.token, state}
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
		set = ",last_error=$4,next_retry_at=NULL"
		args[2] = state
		args = append(args, truncate(sendErr.Error(), 500))
		if state == "failed" {
			delay = 30
			if !q.publication {
				delay = min(5<<min(j.attempts, 6), 300)
				if code == 429 {
					delay = min(30*(j.attempts+1), 300)
				}
				set += ",attempts=attempts+1"
			}
			set = strings.Replace(set, "next_retry_at=NULL", "next_retry_at="+epoch+"+$5", 1)
			args = append(args, delay)
		}
	}
	res, err := tx.ExecContext(ctx, "UPDATE "+q.table+" SET status=$3,claim_token=NULL,claimed_at=NULL,updated_at="+epoch+set+" WHERE id=$1 AND claim_token=$2 AND status='delivering'", args...)
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	if n == 0 || err != nil {
		return false, err
	}
	if !q.publication && sendErr != nil {
		_, err = tx.ExecContext(ctx, `INSERT INTO activity_logs (owner_user_id,kind,platform,channel_config_id,chat_id,action,detail_json,created_at) VALUES ($1,'delivery','telegram',$2,$3,$4,jsonb_strip_nulls(jsonb_build_object('jobId',$5::int,'errorCode',nullif($6::int,0),'retryInSec',nullif($7::int,0))),`+epoch+")", j.owner, j.channel, j.chat, "push."+state, j.id, code, delay)
		if err != nil {
			return false, err
		}
	}
	return true, tx.Commit()
}
