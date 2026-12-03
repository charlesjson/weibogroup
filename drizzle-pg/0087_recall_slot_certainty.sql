-- Freeze the evidence and uniqueness slots for the duration of this repair.
-- The matcher takes message, event and destination locks in this order.
LOCK TABLE messages,alert_events,push_jobs IN EXCLUSIVE MODE;
--> statement-breakpoint
CREATE TABLE "recall_event_repairs" (
	"alert_event_id" integer PRIMARY KEY NOT NULL,
	"prior_state" jsonb NOT NULL
);
--> statement-breakpoint
ALTER TABLE "recall_event_repairs" ADD CONSTRAINT "recall_event_repairs_alert_event_id_alert_events_id_fk" FOREIGN KEY ("alert_event_id") REFERENCES "alert_events"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
-- A template-only notice in 0082 produced an empty outbox body. Its original
-- can already be archived although the unique event is still dead. Match only
-- the invalid-payload terminal reason (or a previously fenced notice), a
-- recalled slot and an actual attributed original or a recognized placeholder.
CREATE FUNCTION repair_empty_recall_original(event_id integer, observed_source text DEFAULT NULL) RETURNS void LANGUAGE sql AS $repair$
WITH original AS MATERIALIZED (
 SELECT a.id,a.account_id,a.group_id,a.message_id,a.status,a.error,a.source,a.payload_json,a.claimed_at,a.processed_at,
   m.recall_placeholder,m.is_deleted,m.alert_eligible,m.content,m.sender_uid,m.sender_name,m.message_time,g.name AS group_name
 FROM alert_events a JOIN messages m USING(account_id,group_id,message_id) JOIN groups g USING(account_id,group_id)
 WHERE a.id=event_id AND (a.status IN ('awaiting-original','pending','processing') OR
   (a.status='dead' AND a.error='invalid alert payload'))
   AND (m.recall_placeholder=1 OR (m.is_recalled=1 AND nullif(btrim(m.content),'') IS NOT NULL
     AND nullif(m.sender_uid,'') IS NOT NULL AND m.message_time IS NOT NULL))
   AND CASE WHEN pg_input_is_valid(a.payload_json,'jsonb') THEN
     jsonb_typeof(a.payload_json::jsonb->'content')='string' AND btrim(a.payload_json::jsonb->>'content')=''
     ELSE false END
 FOR UPDATE OF m,a
), audit AS (
 INSERT INTO recall_event_repairs(alert_event_id,prior_state)
 SELECT r.id,jsonb_build_object('status',r.status,'error',r.error,'source',r.source,'payload',r.payload_json,
   'claimedAt',r.claimed_at,'processedAt',r.processed_at) FROM original r ON CONFLICT DO NOTHING
), provenance AS (
 UPDATE messages m SET source=coalesce(observed_source,'unknown') FROM original r WHERE r.recall_placeholder=0
   AND (m.account_id,m.group_id,m.message_id)=(r.account_id,r.group_id,r.message_id)
)
UPDATE alert_events a SET
 status=CASE WHEN r.is_deleted<>0 THEN 'suppressed-deleted'
   WHEN r.recall_placeholder=1 OR r.alert_eligible=0 THEN 'awaiting-original' ELSE 'pending' END,
 payload_json=CASE WHEN r.is_deleted=0 AND r.recall_placeholder=0 AND r.alert_eligible=1 THEN
   json_build_object('content',r.content,'senderUid',r.sender_uid,'senderName',coalesce(r.sender_name,r.sender_uid),
     'messageTime',r.message_time,'groupName',r.group_name)::text ELSE a.payload_json END,
 source=CASE WHEN r.recall_placeholder=0 THEN coalesce(observed_source,'unknown') ELSE a.source END,
 error=NULL,claimed_at=NULL,processed_at=NULL
FROM original r WHERE a.id=r.id;
$repair$;
--> statement-breakpoint
SELECT repair_empty_recall_original(a.id) FROM alert_events a JOIN messages m USING(account_id,group_id,message_id)
WHERE (m.recall_placeholder=1 OR m.is_recalled=1)
  AND (a.status IN ('awaiting-original','pending','processing') OR (a.status='dead' AND a.error='invalid alert payload'));
--> statement-breakpoint
-- Old 0086 may already have detached a dead/failed job, including a job
-- detached by frozen 0085. Its last rejection cannot certify preceding leases.
-- Restore one destination fence and retain both the old and new audit judgments.
CREATE TEMP TABLE uncertain_recall_slots ON COMMIT DROP AS
SELECT j.id,a.id AS event_id,j.destination_id FROM push_jobs j
JOIN alert_events a ON a.id::text=j.recall_repair->>'eventId'
JOIN accounts owner ON owner.account_id=a.account_id AND owner.owner_user_id=j.owner_user_id
WHERE j.recall_repair->>'outcome'='undelivered' AND j.destination_id IS NOT NULL
  AND (EXISTS(SELECT 1 FROM notification_channels ch
       WHERE (ch.owner_user_id,ch.platform,ch.channel_config_id)=(j.owner_user_id,j.platform,j.channel_config_id)
         AND ch.updated_at<a.created_at)
       AND j.recall_repair->>'attempts'='0' AND j.recall_repair->>'failedRecords'='0'
       AND j.recall_repair->>'sentAt' IS NULL AND j.recall_repair->>'claimedAt' IS NULL AND
       ((j.recall_repair->>'status'='queued' AND j.recall_repair->>'lastError' IS NULL)
        OR (j.recall_repair->>'status'='cancelled' AND
          j.recall_repair->>'lastError'='Superseded recall placeholder event ' || a.id
          AND EXISTS(SELECT 1 FROM __drizzle_migrations WHERE hash='82be5ac6dddbddaccdd6e5c551ba0d8c7499044999659f520699e9a11e27c9df')))) IS NOT TRUE;
--> statement-breakpoint
UPDATE push_jobs j SET recall_repair=j.recall_repair || jsonb_build_object('priorOutcome','undelivered','outcome','unknown')
FROM uncertain_recall_slots u WHERE j.id=u.id;
--> statement-breakpoint
-- A replacement may have been created between releases. Only remove its slot
-- when it is still pristine. Stop other nonterminal work, leaving the unique
-- key occupied. An acknowledged delivery stays sent and cannot be undone.
WITH replacements AS (
 SELECT j.*,CASE WHEN j.sent_at IS NOT NULL OR j.status='sent' THEN 'delivered'
   WHEN j.status='queued' AND j.attempts=0 AND j.claim_token IS NULL AND j.claimed_at IS NULL
      AND j.last_error IS NULL AND EXISTS(SELECT 1 FROM notification_channels ch JOIN alert_events a ON a.id=j.alert_event_id
        WHERE (ch.owner_user_id,ch.platform,ch.channel_config_id)=(j.owner_user_id,j.platform,j.channel_config_id)
          AND ch.updated_at<a.created_at) THEN 'undelivered' ELSE 'unknown' END AS outcome
 FROM push_jobs j WHERE j.recall_repair IS NULL AND EXISTS(SELECT 1 FROM uncertain_recall_slots u
   WHERE u.event_id=j.alert_event_id AND u.destination_id=j.destination_id)
)
UPDATE push_jobs j SET
 recall_repair=jsonb_build_object('eventId',r.alert_event_id,'status',r.status,'outcome',r.outcome,
   'reason','prior delivery outcome unknown','lastError',r.last_error,'claimedAt',r.claimed_at,
   'updatedAt',r.updated_at,'sentAt',r.sent_at,'attempts',r.attempts,'ruleHitIds',r.rule_hit_ids),
 status=CASE WHEN r.outcome='delivered' THEN 'sent' ELSE 'cancelled' END,
 alert_event_id=CASE WHEN r.outcome='undelivered' THEN NULL ELSE r.alert_event_id END,
 claim_token=NULL,claimed_at=NULL,next_retry_at=NULL,updated_at=extract(epoch from now())::int
FROM replacements r WHERE r.id=j.id;
--> statement-breakpoint
WITH fences AS (
 SELECT DISTINCT ON (event_id,destination_id) id,event_id,destination_id
 FROM uncertain_recall_slots ORDER BY event_id,destination_id,id
)
UPDATE push_jobs j SET alert_event_id=f.event_id FROM fences f WHERE j.id=f.id AND j.alert_event_id IS NULL
 AND NOT EXISTS(SELECT 1 FROM push_jobs held WHERE held.alert_event_id=f.event_id AND held.destination_id=f.destination_id);
