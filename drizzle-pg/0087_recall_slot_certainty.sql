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
-- Previously released delivery slots are reconciled by 0088, including on
-- databases that have already recorded the original version of this migration.
