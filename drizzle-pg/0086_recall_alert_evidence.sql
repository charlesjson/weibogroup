DROP INDEX "idx_webim_inbox_due";--> statement-breakpoint
ALTER TABLE "push_jobs" ADD COLUMN "recall_repair" jsonb;--> statement-breakpoint
ALTER TABLE "webim_inbox" ADD COLUMN "target_misses" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX "idx_webim_inbox_due" ON "webim_inbox" USING btree ("account_id","group_id",("attempts" > 0 OR "target_misses" > 0),"next_at","id") WHERE attempts < 12;
--> statement-breakpoint
-- Old targeted reads counted both missing pages and exceptions. We cannot
-- recover their composition. Keep the deadline and grant these hints one new,
-- bounded error budget (including previously held mixed histories).
UPDATE webim_inbox SET attempts=0 WHERE attempts>0
  AND CASE WHEN pg_input_is_valid(payload,'jsonb') AND payload IS JSON OBJECT THEN (payload::json#>>'{info,id}') ~ '^[1-9][0-9]{0,29}$' ELSE false END;
--> statement-breakpoint
-- c0fd9d9 could already have detached an old job. Its exact event-id marker
-- survives even after its former error/hit list has been overwritten.
CREATE TEMP TABLE recall_jobs_before ON COMMIT DROP AS
SELECT j.*,a.id AS event_id
FROM alert_events a JOIN messages m USING(account_id,group_id,message_id)
JOIN push_jobs j ON j.alert_event_id=a.id
WHERE a.status='awaiting-original' OR m.recall_placeholder=1 OR m.is_recalled=1
UNION ALL
SELECT j.*,a.id AS event_id FROM push_jobs j JOIN alert_events a
 ON j.last_error='Superseded recall placeholder event ' || a.id
JOIN accounts owner ON owner.account_id=a.account_id AND owner.owner_user_id=j.owner_user_id
WHERE j.alert_event_id IS NULL AND j.status='cancelled' AND j.last_error LIKE 'Superseded recall placeholder event %'
 AND CASE WHEN pg_input_is_valid(j.alert_json,'jsonb') AND j.alert_json IS JSON OBJECT THEN (j.alert_json::json->>'accountId', j.alert_json::json->>'groupId',j.alert_json::json->>'messageId')
       =(a.account_id,a.group_id,a.message_id) ELSE false END;
--> statement-breakpoint
CREATE INDEX ON recall_jobs_before(event_id);
--> statement-breakpoint
-- Identify the exact SQL serializer used to synthesize a payload from the
-- message table in the old migration. Such an outbox is not independent
-- evidence of how the original arrived. A matching original producer outbox
-- is evidence; the placeholder's first-writer source never is.
CREATE TEMP TABLE recall_slots ON COMMIT DROP AS
WITH candidates AS (
 SELECT a.id,a.account_id,a.group_id,a.message_id,a.status,a.source,a.payload_json,m.content,m.sender_uid,m.message_time,
        m.is_deleted,m.is_recalled,m.recall_placeholder,m.alert_eligible,
        CASE WHEN pg_input_is_valid(a.payload_json,'jsonb') AND a.payload_json IS JSON OBJECT THEN a.payload_json::json END AS p
 FROM alert_events a JOIN messages m USING(account_id,group_id,message_id)
 WHERE a.status='awaiting-original' OR m.recall_placeholder=1 OR m.is_recalled=1
), evidence AS (
 SELECT c.*,
   c.payload_json=json_build_object('content',p->'content','senderUid',p->'senderUid',
     'senderName',p->'senderName','messageTime',p->'messageTime','groupName',p->'groupName')::text AS synthesized,
   (coalesce(p->>'senderUid','')='' AND (p->>'content') ~* '(撤回.{0,20}消息|\mrecall(ed)?\M)'
       AND (p->>'content') IS DISTINCT FROM c.content) AS notice
 FROM candidates c
)
SELECT e.id,e.account_id,e.group_id,e.message_id,
  CASE WHEN e.source IN ('realtime','latest-poll','startup','catchup','backfill','manual-history','viewer-sync','viewer-older')
     AND NOT e.synthesized AND NOT coalesce(e.notice,false)
     AND e.p->>'content'=e.content AND e.p->>'senderUid'=e.sender_uid AND e.p->>'messageTime'=e.message_time::text
     THEN e.source ELSE 'unknown' END AS original_source
FROM evidence e WHERE e.status='awaiting-original' OR e.recall_placeholder=1
   OR (e.synthesized AND EXISTS(SELECT 1 FROM __drizzle_migrations
      WHERE hash='82be5ac6dddbddaccdd6e5c551ba0d8c7499044999659f520699e9a11e27c9df'))
   OR e.notice OR EXISTS (
     SELECT 1 FROM recall_jobs_before j WHERE j.event_id=e.id AND (j.alert_event_id IS NULL
       OR CASE WHEN pg_input_is_valid(j.alert_json,'jsonb') AND j.alert_json IS JSON OBJECT THEN
        (j.alert_json::json->>'content') ~* '(撤回.{0,20}消息|\mrecall(ed)?\M)'
        AND (j.alert_json::json->>'content') IS DISTINCT FROM e.content ELSE false END));
--> statement-breakpoint
CREATE UNIQUE INDEX ON recall_slots(id);
--> statement-breakpoint
-- A recorded producer event whose original body, author and time match is
-- independent source evidence even if the old message kept the notice source.
UPDATE messages m SET source=a.source FROM alert_events a
WHERE (a.account_id,a.group_id,a.message_id)=(m.account_id,m.group_id,m.message_id)
  AND m.is_recalled=1 AND m.recall_placeholder=0 AND m.source IS DISTINCT FROM a.source
  AND a.source IN ('realtime','latest-poll','startup','catchup','backfill','manual-history','viewer-sync','viewer-older')
  AND NOT EXISTS(SELECT 1 FROM recall_slots r WHERE r.id=a.id)
  AND CASE WHEN pg_input_is_valid(a.payload_json,'jsonb') AND a.payload_json IS JSON OBJECT THEN a.payload_json::json->>'content'=m.content
    AND a.payload_json::json->>'senderUid'=m.sender_uid AND a.payload_json::json->>'messageTime'=m.message_time::text
    ELSE false END;
--> statement-breakpoint
-- Source-less recovered originals may also have no outbox yet. Their first
-- slot source is insufficient for matcher backfill. Future eligible captures
-- record the observed source on the actual transition.
UPDATE messages m SET source='unknown'
WHERE m.is_recalled=1 AND m.recall_placeholder=0 AND NOT EXISTS (
 SELECT 1 FROM alert_events a WHERE (a.account_id,a.group_id,a.message_id)=(m.account_id,m.group_id,m.message_id));
--> statement-breakpoint
UPDATE messages m SET source=r.original_source FROM recall_slots r
WHERE (m.account_id,m.group_id,m.message_id)=(r.account_id,r.group_id,r.message_id)
  AND m.recall_placeholder=0 AND m.source IS DISTINCT FROM r.original_source;
--> statement-breakpoint
-- Only a pristine pre-claim queue slot proves the provider was never called.
-- A lost success writeback followed by lease reclaim leaves the same attempts
-- and final rejection logs as a job that only failed. Keep those slots blocked.
WITH failures AS (
 SELECT l.owner_user_id,l.platform,l.channel_config_id,l.chat_id,l.detail_json->>'jobId' AS job_id,
   count(*) AS n,bool_and(coalesce(l.detail_json->>'errorCode','')='429') AS rejected
 FROM activity_logs l JOIN recall_jobs_before j ON j.id::text=l.detail_json->>'jobId'
 JOIN recall_slots r ON r.id=j.event_id
 WHERE l.kind='delivery' AND l.action='push.failed'
 GROUP BY l.owner_user_id,l.platform,l.channel_config_id,l.chat_id,l.detail_json->>'jobId'
), evidence AS (
 SELECT j.*,coalesce(f.n,0) AS failed_records,coalesce(f.rejected,false) AS all_429,CASE WHEN j.sent_at IS NOT NULL OR j.status='sent' THEN 'delivered'
   -- Disabling a channel can turn a reclaimed 'sending' job back into
   -- 'queued'. Require the channel's last change to predate the outbox
   -- event itself. Both timestamps come from PostgreSQL, with second precision.
   WHEN EXISTS (SELECT 1 FROM notification_channels ch JOIN alert_events a ON a.id=j.event_id
       WHERE (ch.owner_user_id,ch.platform,ch.channel_config_id)=(j.owner_user_id,j.platform,j.channel_config_id)
         AND ch.updated_at<a.created_at)
     AND j.attempts=0 AND j.claimed_at IS NULL AND j.claim_token IS NULL AND coalesce(f.n,0)=0
     AND ((j.status='queued' AND j.last_error IS NULL) OR
       -- Frozen 0085 detached only queued, failed, or sending. Failed increments
       -- attempts; sending has a claim timestamp which that migration preserved.
       (j.status='cancelled' AND j.alert_event_id IS NULL
        AND j.last_error='Superseded recall placeholder event ' || j.event_id
        AND EXISTS(SELECT 1 FROM __drizzle_migrations WHERE hash='82be5ac6dddbddaccdd6e5c551ba0d8c7499044999659f520699e9a11e27c9df')))
      THEN 'undelivered'
   ELSE 'unknown' END AS outcome
 FROM recall_jobs_before j JOIN recall_slots r ON r.id=j.event_id
 LEFT JOIN failures f ON f.owner_user_id=j.owner_user_id AND f.platform=j.platform
    AND f.channel_config_id=j.channel_config_id AND f.chat_id=j.target_chat AND f.job_id=j.id::text
)
UPDATE push_jobs j SET
 recall_repair=jsonb_build_object('eventId',e.event_id,'status',e.status,'outcome',e.outcome,
  'attempts',e.attempts,'failedRecords',e.failed_records,'allFailures429',e.all_429,'sentAt',e.sent_at,
  'lastError',e.last_error,'ruleHitIds',e.rule_hit_ids,'claimedAt',e.claimed_at,'updatedAt',e.updated_at,
  'ruleHits',coalesce((SELECT jsonb_agg(to_jsonb(h)) FROM rule_hits h WHERE h.id=ANY(e.rule_hit_ids)),'[]'::jsonb)),
 status=CASE WHEN e.outcome='delivered' THEN 'sent' ELSE 'cancelled' END,
 alert_event_id=CASE WHEN e.outcome='undelivered' THEN NULL ELSE j.alert_event_id END,
 rule_hit_ids='{}',claim_token=NULL,claimed_at=NULL,next_retry_at=NULL,updated_at=extract(epoch from now())::int
FROM evidence e WHERE e.id=j.id;
--> statement-breakpoint
-- Restore one blocking destination slot if historical 0085 detached it while
-- delivery was uncertain. Never duplicate a destination already acknowledged.
WITH retained AS (
 SELECT DISTINCT ON (r.id,j.destination_id) j.id,r.id AS event_id,j.destination_id
 FROM push_jobs j JOIN recall_slots r ON j.recall_repair->>'eventId'=r.id::text
 WHERE j.alert_event_id IS NULL AND j.recall_repair->>'outcome' IN ('unknown','delivered')
   AND j.destination_id IS NOT NULL
 ORDER BY r.id,j.destination_id,(j.recall_repair->>'outcome'='delivered') DESC,j.id
)
UPDATE push_jobs j SET alert_event_id=r.event_id FROM retained r WHERE j.id=r.id
 AND NOT EXISTS(SELECT 1 FROM push_jobs held WHERE held.alert_event_id=r.event_id AND held.destination_id=r.destination_id);
--> statement-breakpoint
DELETE FROM rule_hits h USING recall_slots r
WHERE (h.account_id,h.group_id,h.message_id)=(r.account_id,r.group_id,r.message_id);
--> statement-breakpoint
UPDATE alert_events a SET status=CASE WHEN m.is_deleted<>0 THEN 'suppressed-deleted'
 WHEN m.recall_placeholder=1 OR m.alert_eligible=0 THEN 'awaiting-original' ELSE 'pending' END,
 source=CASE WHEN m.recall_placeholder=0 THEN r.original_source ELSE a.source END,
 payload_json=CASE WHEN m.is_deleted=0 AND m.recall_placeholder=0 AND m.alert_eligible=1 THEN
  json_build_object('content',m.content,'senderUid',m.sender_uid,'senderName',coalesce(m.sender_name,m.sender_uid),
    'messageTime',m.message_time,'groupName',g.name)::text ELSE a.payload_json END,
 claimed_at=NULL,processed_at=NULL,error=NULL
FROM recall_slots r JOIN messages m USING(account_id,group_id,message_id) JOIN groups g USING(account_id,group_id)
WHERE a.id=r.id;
