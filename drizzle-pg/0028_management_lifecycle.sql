ALTER TABLE "accounts"
ADD COLUMN "archived_at" integer;
--> statement-breakpoint
CREATE INDEX "idx_accounts_archived_updated"
ON "accounts" ("archived_at", "updated_at" DESC, "account_id");
--> statement-breakpoint
ALTER TABLE "messages"
ADD COLUMN "deleted_at" integer;
--> statement-breakpoint
UPDATE "messages"
SET "deleted_at" = "updated_at"
WHERE "is_deleted" = 1 AND "deleted_at" IS NULL;
--> statement-breakpoint
CREATE INDEX "idx_messages_trash"
ON "messages" ("is_deleted", "deleted_at" DESC, "account_id", "group_id", "message_id");
--> statement-breakpoint
ALTER TABLE "history_jobs"
ADD COLUMN "retry_of_job_id" integer;
--> statement-breakpoint
ALTER TABLE "history_jobs"
ADD COLUMN "paused_at" integer;
--> statement-breakpoint
ALTER TABLE "history_jobs"
ADD CONSTRAINT "history_jobs_retry_of_fk"
FOREIGN KEY ("retry_of_job_id") REFERENCES "history_jobs"("id") ON DELETE SET NULL;
--> statement-breakpoint
DROP INDEX IF EXISTS "uq_history_jobs_active";
--> statement-breakpoint
DROP INDEX IF EXISTS "uq_history_jobs_active_catchup";
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_history_jobs_active"
ON "history_jobs" ("account_id", "group_id", "job_kind")
WHERE "status" IN ('queued', 'running', 'paused', 'canceling') AND "job_kind" <> 'catchup';
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_history_jobs_active_catchup"
ON "history_jobs" ("session_id")
WHERE "status" IN ('queued', 'running', 'paused', 'canceling') AND "job_kind" = 'catchup';
