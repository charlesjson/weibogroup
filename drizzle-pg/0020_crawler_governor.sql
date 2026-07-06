-- Crawler governor foundation (additive-only).
--
-- Rollback, if needed:
--   DROP TABLE IF EXISTS "worker_heartbeats";
--   DROP TABLE IF EXISTS "crawl_commands";
--   ALTER TABLE "history_jobs" DROP COLUMN IF EXISTS "payload_json";
--   ALTER TABLE "accounts" DROP COLUMN IF EXISTS "session_checked_at";
--   ALTER TABLE "accounts" DROP COLUMN IF EXISTS "session_status";

ALTER TABLE "accounts"
ADD COLUMN IF NOT EXISTS "session_status" text NOT NULL DEFAULT 'unknown';
--> statement-breakpoint
ALTER TABLE "accounts"
ADD COLUMN IF NOT EXISTS "session_checked_at" integer;
--> statement-breakpoint
ALTER TABLE "history_jobs"
ADD COLUMN IF NOT EXISTS "payload_json" jsonb;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "crawl_commands" (
  "id" serial PRIMARY KEY,
  "account_id" text NOT NULL,
  "group_id" text NOT NULL,
  "kind" text NOT NULL,
  "payload_json" jsonb,
  "status" text NOT NULL DEFAULT 'pending',
  "result_json" jsonb,
  "error" text,
  "claimed_by" text,
  "claimed_at" integer,
  "expires_at" integer NOT NULL,
  "created_at" integer NOT NULL,
  "updated_at" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_crawl_commands_claim"
ON "crawl_commands" ("status", "account_id", "created_at");
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_crawl_commands_active"
ON "crawl_commands" ("account_id", "group_id", "kind")
WHERE "status" IN ('pending', 'running');
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "worker_heartbeats" (
  "worker_key" text PRIMARY KEY,
  "owner" text NOT NULL,
  "session_status" text NOT NULL DEFAULT 'unknown',
  "breaker_state" text NOT NULL DEFAULT 'closed',
  "last_beat_at" integer NOT NULL,
  "last_realtime_at" integer,
  "last_poll_ok_at" integer,
  "requests_last_min" integer NOT NULL DEFAULT 0,
  "external_requests_pending" integer NOT NULL DEFAULT 0,
  "counters_json" jsonb,
  "updated_at" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "worker_heartbeats"
ADD COLUMN IF NOT EXISTS "external_requests_pending" integer NOT NULL DEFAULT 0;
