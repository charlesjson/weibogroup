DROP INDEX "idx_webim_inbox_due";--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "webim_served_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "webim_served_retry" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_webim_inbox_due" ON "webim_inbox" USING btree ("account_id","group_id",("attempts" > 0),"next_at","id") WHERE attempts < 12;
--> statement-breakpoint
-- 0084 could assign the notice its own immutable user slot when type was absent,
-- or flag an independent 344 notice as its target. Only use explicit valid IDs.
CREATE TEMP TABLE legacy_webim_targets ON COMMIT DROP AS
SELECT DISTINCT m.account_id,m.group_id,m.message_id AS event_mid,t.id AS target_mid
FROM messages m CROSS JOIN LATERAL jsonb_array_elements_text(
  CASE jsonb_typeof(m.raw_json->'ids') WHEN 'array' THEN m.raw_json->'ids'
    ELSE jsonb_build_array(m.raw_json->'ids') END
) t(id)
WHERE m.message_type IN (331,344) AND m.raw_json ? 'ids' AND t.id ~ '^[1-9][0-9]{0,29}$';
--> statement-breakpoint
INSERT INTO message_recalls(account_id,group_id,message_id)
SELECT DISTINCT account_id,group_id,target_mid FROM legacy_webim_targets ON CONFLICT DO NOTHING;
--> statement-breakpoint
UPDATE messages m SET recall_placeholder=t.same_mid::int, is_system=1,message_kind='system_notice',
  is_recalled=EXISTS(SELECT 1 FROM message_recalls r
    WHERE (r.account_id,r.group_id,r.message_id)=(m.account_id,m.group_id,m.message_id))::int
FROM (SELECT account_id,group_id,event_mid,bool_or(event_mid=target_mid) AS same_mid
  FROM legacy_webim_targets GROUP BY account_id,group_id,event_mid) t
WHERE (m.account_id,m.group_id,m.message_id)=(t.account_id,t.group_id,t.event_mid);
--> statement-breakpoint
UPDATE messages m SET is_recalled=1 FROM legacy_webim_targets t WHERE m.is_recalled=0
  AND (m.account_id,m.group_id,m.message_id)=(t.account_id,t.group_id,t.target_mid);
--> statement-breakpoint
UPDATE messages SET alert_eligible=0 WHERE recall_placeholder=1 AND alert_eligible<>0;
--> statement-breakpoint
DELETE FROM message_assets a USING messages m WHERE m.recall_placeholder=1
  AND (a.account_id,a.group_id,a.message_id)=(m.account_id,m.group_id,m.message_id);
--> statement-breakpoint
-- Fence old claims and preserve the identity of any event already consumed.
-- The original may already have replaced the 0084 placeholder. In that case
-- require a senderless recall payload and a distinct, now-attributed original.
UPDATE alert_events a SET status='awaiting-original',claimed_at=NULL,processed_at=NULL,error=NULL
FROM messages m WHERE (a.account_id,a.group_id,a.message_id)=(m.account_id,m.group_id,m.message_id)
  AND (m.recall_placeholder=1 OR (m.is_recalled=1 AND m.alert_eligible=1
    AND m.sender_uid IS NOT NULL AND m.content IS NOT NULL
    AND CASE WHEN a.payload_json IS JSON OBJECT THEN
      coalesce(a.payload_json::json->>'senderUid','')=''
      AND (a.payload_json::json->>'content') ~* '(撤回.{0,20}消息|\mrecall(ed)?\M)'
      AND (a.payload_json::json->>'content') IS DISTINCT FROM m.content
      ELSE false END));
--> statement-breakpoint
-- Revoke undelivered work from the erroneous match and release its unique
-- destination slot. Keep the superseded job and any external delivery history.
UPDATE push_jobs j SET status='cancelled',claim_token=NULL,alert_event_id=NULL,rule_hit_ids='{}',
  last_error='Superseded recall placeholder event ' || a.id,updated_at=extract(epoch from now())::int
FROM alert_events a WHERE a.status='awaiting-original' AND j.alert_event_id=a.id
  AND j.status IN ('queued','failed','sending');
--> statement-breakpoint
-- Re-evaluate hits from the notice; retain those referenced by a delivery
-- that already crossed the send boundary.
DELETE FROM rule_hits h USING alert_events a
WHERE a.status='awaiting-original'
  AND (h.account_id,h.group_id,h.message_id)=(a.account_id,a.group_id,a.message_id)
  AND NOT EXISTS(SELECT 1 FROM push_jobs j WHERE j.alert_event_id=a.id AND h.id=ANY(j.rule_hit_ids));
--> statement-breakpoint
UPDATE alert_events a SET status='pending',source=m.source,
  payload_json=json_build_object('content',m.content,'senderUid',m.sender_uid,
    'senderName',coalesce(m.sender_name,m.sender_uid),'messageTime',m.message_time,'groupName',g.name)::text
FROM messages m JOIN groups g USING(account_id,group_id)
WHERE a.status='awaiting-original' AND m.recall_placeholder=0
  AND (a.account_id,a.group_id,a.message_id)=(m.account_id,m.group_id,m.message_id);
