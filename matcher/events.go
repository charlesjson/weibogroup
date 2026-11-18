package main

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"time"

	"github.com/lib/pq"
)

type worker struct {
	db    *sql.DB
	zone  *time.Location
	regex *regexEngine
}

const claimSQL = `
WITH candidates AS MATERIALIZED (
 SELECT id FROM alert_events WHERE status='pending'
 OR (status='processing' AND claimed_at <= extract(epoch from now())::int-300)
 ORDER BY id LIMIT 100 FOR UPDATE SKIP LOCKED
), claimed AS (
 UPDATE alert_events a SET status='processing', claimed_at=extract(epoch from now())::int
 FROM candidates c WHERE a.id=c.id RETURNING a.id,a.claimed_at
) SELECT id,claimed_at FROM claimed ORDER BY id`

type claim struct{ id, at int }

func (w *worker) tick(ctx context.Context) error {
	rows, err := w.db.QueryContext(ctx, claimSQL)
	if err != nil {
		return err
	}
	claims := []claim{}
	for rows.Next() {
		var c claim
		if err = rows.Scan(&c.id, &c.at); err != nil {
			rows.Close()
			return err
		}
		claims = append(claims, c)
	}
	rows.Close()
	if err = rows.Err(); err != nil {
		return err
	}
	if len(claims) > 0 {
		slog.Info("matcher claimed events", "count", len(claims))
	}
	for _, c := range claims {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		if err = w.process(ctx, c); err != nil && ctx.Err() == nil {
			// Retry with a fresh transaction and fresh rules after concurrent edits.
			if err = w.process(ctx, c); err != nil {
				logFailure("process event", c.id, err)
			}
		}
	}
	return nil
}

func (w *worker) process(ctx context.Context, c claim) error {
	tx, err := w.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	var e event
	var raw string
	var owner sql.NullString
	err = tx.QueryRowContext(ctx, `SELECT a.id,a.account_id,a.group_id,a.message_id,a.source,a.payload_json,u.owner_user_id
		FROM alert_events a LEFT JOIN accounts u ON u.account_id=a.account_id
		WHERE a.id=$1 AND a.status='processing' AND a.claimed_at=$2 FOR UPDATE OF a`, c.id, c.at).
		Scan(&e.ID, &e.Account, &e.Group, &e.Message, &e.Source, &raw, &owner)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return err
	}
	e.Owner = owner.String
	p := parsePayload(raw)
	var reason string
	switch {
	case p.Content == "":
		reason = "invalid alert payload"
	case !owner.Valid:
		reason = "alert account owner is missing"
	default:
		if err = w.matchEvent(ctx, tx, e, p); err != nil {
			return err
		}
	}
	status := "done"
	if reason != "" {
		status = "dead"
	}
	_, err = tx.ExecContext(ctx, `UPDATE alert_events SET status=$2,error=nullif($3,''),processed_at=extract(epoch from now())::int WHERE id=$1`, c.id, status, reason)
	if err != nil {
		return err
	}
	return tx.Commit()
}

func loadRules(ctx context.Context, tx *sql.Tx, owner string) ([]rule, error) {
	rows, err := tx.QueryContext(ctx, `SELECT id,match_type,keywords,source_accounts,source_groups,
		source_sender_uids,source_sender_names,ingest_sources FROM monitor_rules
		WHERE enabled=1 AND owner_user_id=$1 ORDER BY created_at DESC,id DESC`, owner)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var rules []rule
	for rows.Next() {
		var r rule
		var fields [6][]byte
		if err = rows.Scan(&r.ID, &r.MatchType, &fields[0], &fields[1], &fields[2], &fields[3], &fields[4], &fields[5]); err != nil {
			return nil, err
		}
		for i, target := range []*[]string{&r.Keywords, &r.SourceAccounts, &r.SourceGroups, &r.SourceSenderUids, &r.SourceSenderNames, &r.IngestSources} {
			var items []any
			if json.Unmarshal(fields[i], &items) == nil {
				for _, item := range items {
					*target = append(*target, fmt.Sprint(item))
				}
			}
			*target = clean(*target)
		}
		rules = append(rules, r)
	}
	return rules, rows.Err()
}

func (w *worker) matchEvent(ctx context.Context, tx *sql.Tx, e event, p payload) error {
	rules, err := loadRules(ctx, tx, e.Owner)
	if err != nil {
		return err
	}
	for _, r := range rules {
		keywords := r.match(e, p, w.regex)
		if keywords == nil {
			continue
		}
		hits := keywords
		source := "keyword"
		if len(hits) == 0 {
			hits = []string{""}
			source = "sender"
		}
		ids := []int64{}
		for _, k := range hits {
			var id int64
			err = tx.QueryRowContext(ctx, `INSERT INTO rule_hits(rule_id,account_id,group_id,message_id,matched_keyword,message_time,sender_uid,sender_name,created_at)
				VALUES($1,$2,$3,$4,$5,$6,nullif($7,''),nullif($8,''),extract(epoch from now())::int)
				ON CONFLICT ON CONSTRAINT uq_rule_hits_rule_message_keyword DO NOTHING RETURNING id`, r.ID, e.Account, e.Group, e.Message, k, p.MessageTime, p.SenderUID, p.SenderName).Scan(&id)
			if errors.Is(err, sql.ErrNoRows) {
				err = tx.QueryRowContext(ctx, `SELECT id FROM rule_hits WHERE rule_id=$1 AND account_id=$2 AND group_id=$3 AND message_id=$4 AND matched_keyword=$5`, r.ID, e.Account, e.Group, e.Message, k).Scan(&id)
			}
			if err != nil {
				return err
			}
			ids = append(ids, id)
		}
		group := p.GroupName
		if group == "" {
			group = e.Source
		}
		stamp := time.Now().Unix()
		if p.MessageTime != nil {
			stamp = *p.MessageTime
		}
		alert, err := json.Marshal(map[string]any{"accountId": e.Account, "groupId": e.Group, "messageId": e.Message, "ruleId": r.ID, "routeSource": source,
			"matchedKeywords": keywords, "content": p.Content, "senderName": p.SenderName, "groupName": trim(group), "messageTime": stamp})
		if err != nil {
			return err
		}
		if err = w.deliver(ctx, tx, e, r.ID, ids, string(alert)); err != nil {
			return err
		}
	}
	return nil
}

type destination struct {
	id, channel              int
	platform, chat, template string
	policy                   strategy
}

func (w *worker) deliver(ctx context.Context, tx *sql.Tx, e event, ruleID int, hits []int64, alert string) error {
	// Serialize decisions for each destination before reading its throttle state.
	rows, err := tx.QueryContext(ctx, `SELECT d.id,t.channel_config_id,d.platform,t.chat_id,d.template,d.push_strategy
		FROM monitor_rule_destinations d JOIN push_targets t ON t.id=d.target_id
		WHERE d.rule_id=$1 AND d.enabled=1 AND t.enabled=1 ORDER BY d.id FOR UPDATE OF d`, ruleID)
	if err != nil {
		return err
	}
	defer rows.Close()
	var dests []destination
	for rows.Next() {
		var d destination
		var policy []byte
		if err = rows.Scan(&d.id, &d.channel, &d.platform, &d.chat, &d.template, &policy); err != nil {
			return err
		}
		if err = json.Unmarshal(policy, &d.policy); err != nil {
			return err
		}
		dests = append(dests, d)
	}
	if err = rows.Err(); err != nil {
		return err
	}
	for _, d := range dests {
		now := time.Now().In(w.zone)
		var last, count int64
		err = tx.QueryRowContext(ctx, `SELECT coalesce((SELECT coalesce(sent_at,created_at) FROM push_jobs WHERE destination_id=$1
			AND status IN ('queued','sending','delivering','sent') ORDER BY coalesce(sent_at,created_at) DESC LIMIT 1),0),
			(SELECT count(*) FROM push_jobs WHERE destination_id=$1 AND created_at >= $2 AND status <> 'cancelled')`, d.id, now.Unix()-3600).Scan(&last, &count)
		if err != nil {
			return err
		}
		if !d.policy.allows(now, last, count) {
			continue
		}
		_, err = tx.ExecContext(ctx, `INSERT INTO push_jobs(owner_user_id,alert_event_id,platform,channel_config_id,rule_id,destination_id,
			target_chat,rule_hit_ids,alert_json,template,created_at,updated_at)
			VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,nullif($10,''),$11,$11)
			ON CONFLICT (alert_event_id,destination_id) DO NOTHING`, e.Owner, e.ID, d.platform, d.channel, ruleID, d.id, d.chat, pq.Array(hits), alert, d.template, now.Unix())
		if err != nil {
			return err
		}
	}
	return nil
}
