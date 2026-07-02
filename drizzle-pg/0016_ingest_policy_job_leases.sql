-- Durable ingestion policy (F-A): which path saved a message, and whether it may
-- ever raise an alert. Existing rows default to alert_eligible = 0 so a matcher
-- backfill can never resurrect alerts for previously crawled history.
ALTER TABLE "messages"
ADD COLUMN "source" text NOT NULL DEFAULT 'unknown';
--> statement-breakpoint
ALTER TABLE "messages"
ADD COLUMN "alert_eligible" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_messages_alert_eligible"
ON "messages" ("inserted_at") WHERE "alert_eligible" = 1;
--> statement-breakpoint
-- Single-page-quantum scheduling + crash-safe ownership for history jobs.
ALTER TABLE "history_jobs"
ADD COLUMN "lease_owner" text;
--> statement-breakpoint
ALTER TABLE "history_jobs"
ADD COLUMN "lease_expires_at" integer;
--> statement-breakpoint
ALTER TABLE "history_jobs"
ADD COLUMN "next_run_at" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "history_jobs"
ADD COLUMN "attempts" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "history_jobs"
ADD COLUMN "pages_done" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "history_jobs"
ADD COLUMN "completion_reason" text;
--> statement-breakpoint
-- Best-effort display backfill for already-finished jobs (never used for control flow).
UPDATE "history_jobs"
SET "pages_done" = CASE WHEN "request_count" > 0 THEN CEIL("fetched_count"::numeric / "request_count") ELSE 0 END
WHERE "status" IN ('succeeded', 'failed', 'canceled') AND "fetched_count" > 0;
--> statement-breakpoint
-- De-duplicate active jobs before the partial unique indexes (F-DEDUP): keep the
-- newest active row per identity; older duplicates are sealed as canceled.
-- Crawled data is untouched — the surviving job's cursor still resumes from the
-- true oldest stored message. Catch-up jobs are identified per session gap, so
-- they dedupe on session_id rather than (account, group).
UPDATE "history_jobs" h
SET "status" = 'canceled',
    "completion_reason" = 'superseded-duplicate',
    "finished_at" = EXTRACT(EPOCH FROM now())::integer,
    "updated_at" = EXTRACT(EPOCH FROM now())::integer
WHERE h."status" IN ('queued', 'running', 'canceling')
  AND h."job_kind" <> 'catchup'
  AND EXISTS (
    SELECT 1 FROM "history_jobs" newer
    WHERE newer."account_id" = h."account_id"
      AND newer."group_id" = h."group_id"
      AND newer."job_kind" = h."job_kind"
      AND newer."status" IN ('queued', 'running', 'canceling')
      AND newer."id" > h."id"
  );
--> statement-breakpoint
UPDATE "history_jobs" h
SET "status" = 'canceled',
    "completion_reason" = 'superseded-duplicate',
    "finished_at" = EXTRACT(EPOCH FROM now())::integer,
    "updated_at" = EXTRACT(EPOCH FROM now())::integer
WHERE h."status" IN ('queued', 'running', 'canceling')
  AND h."job_kind" = 'catchup'
  AND h."session_id" IS NOT NULL
  AND EXISTS (
    SELECT 1 FROM "history_jobs" newer
    WHERE newer."session_id" = h."session_id"
      AND newer."job_kind" = 'catchup'
      AND newer."status" IN ('queued', 'running', 'canceling')
      AND newer."id" > h."id"
  );
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_history_jobs_active"
ON "history_jobs" ("account_id", "group_id", "job_kind")
WHERE "status" IN ('queued', 'running', 'canceling') AND "job_kind" <> 'catchup';
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_history_jobs_active_catchup"
ON "history_jobs" ("session_id")
WHERE "status" IN ('queued', 'running', 'canceling') AND "job_kind" = 'catchup';
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_history_jobs_claim"
ON "history_jobs" ("account_id", "status", "next_run_at");
--> statement-breakpoint
-- Exclusive per-account ownership (F1): at most one collector process may drive
-- an account's browser profile at a time. Expired leases are reclaimable.
CREATE TABLE IF NOT EXISTS "account_leases" (
  "account_id" text PRIMARY KEY,
  "owner" text NOT NULL,
  "expires_at" integer NOT NULL,
  "acquired_at" integer NOT NULL,
  "updated_at" integer NOT NULL
);
