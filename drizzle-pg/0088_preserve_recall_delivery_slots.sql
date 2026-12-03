-- Freeze the event/destination unique keys while cancelling runnable copies.
LOCK TABLE alert_events,push_jobs IN EXCLUSIVE MODE;
--> statement-breakpoint
-- Historical 0086/0087 identified these jobs and detached them. Their
-- 'undelivered' verdict did not record every persisted delivery start.
CREATE TEMP TABLE released_recall_jobs ON COMMIT DROP AS
SELECT j.id,a.id AS event_id,j.destination_id FROM push_jobs j
JOIN alert_events a ON a.id::text=j.recall_repair->>'eventId'
WHERE j.recall_repair->>'outcome'='undelivered'
UNION ALL
-- Frozen 0085 could detach a job whose old payload a later migration could
-- not decode. Its machine-written marker records the original event PK.
SELECT j.id,a.id,j.destination_id FROM push_jobs j
JOIN alert_events a ON j.last_error='Superseded recall placeholder event ' || a.id
JOIN accounts owner ON owner.account_id=a.account_id AND owner.owner_user_id=j.owner_user_id
WHERE j.recall_repair IS NULL AND j.status='cancelled' AND j.alert_event_id IS NULL
  AND EXISTS(SELECT 1 FROM __drizzle_migrations WHERE hash='82be5ac6dddbddaccdd6e5c551ba0d8c7499044999659f520699e9a11e27c9df');
--> statement-breakpoint
CREATE INDEX ON released_recall_jobs(event_id,destination_id);
--> statement-breakpoint
-- Keep the original audit, including the old verdict. A replacement might
-- already occupy the key and have a separate acknowledged (or lost) send.
WITH affected AS (
  SELECT id,event_id FROM released_recall_jobs
  UNION
  SELECT j.id,j.alert_event_id FROM push_jobs j
  JOIN released_recall_jobs old ON (j.alert_event_id,j.destination_id)=(old.event_id,old.destination_id)
  WHERE j.recall_repair IS NULL
), evidence AS (
  SELECT j.id,a.event_id,
    CASE WHEN j.sent_at IS NOT NULL OR j.status='sent' THEN 'delivered' ELSE 'unknown' END AS outcome,
    CASE WHEN j.recall_repair IS NOT NULL THEN j.recall_repair || jsonb_build_object('priorOutcome',j.recall_repair->>'outcome')
      ELSE jsonb_build_object('eventId',a.event_id,'status',j.status,'lastError',j.last_error,
        'claimedAt',j.claimed_at,'sentAt',j.sent_at,'updatedAt',j.updated_at,'attempts',j.attempts,'ruleHitIds',j.rule_hit_ids)
    END AS audit
  FROM affected a JOIN push_jobs j ON j.id=a.id
)
UPDATE push_jobs j SET recall_repair=e.audit || jsonb_build_object('outcome',e.outcome,'slotRepairReason','legacy delivery history incomplete'),
  status=CASE WHEN e.outcome='delivered' THEN 'sent' ELSE 'cancelled' END,
  claim_token=NULL,claimed_at=NULL,next_retry_at=NULL,updated_at=extract(epoch from now())::int
FROM evidence e WHERE j.id=e.id;
--> statement-breakpoint
-- Keep the current holder, including a stopped or already sent replacement.
-- If there was none, one of the original rows reserves the exact same key.
WITH vacant AS (
  SELECT DISTINCT ON (r.event_id,r.destination_id) r.*
  FROM released_recall_jobs r
  WHERE r.destination_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM push_jobs j WHERE (j.alert_event_id,j.destination_id)=(r.event_id,r.destination_id))
  ORDER BY r.event_id,r.destination_id,r.id
)
UPDATE push_jobs j SET alert_event_id=v.event_id FROM vacant v WHERE j.id=v.id AND j.alert_event_id IS NULL;
