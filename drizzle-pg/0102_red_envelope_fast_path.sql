ALTER TABLE "alert_events" ADD COLUMN IF NOT EXISTS "priority" smallint NOT NULL DEFAULT 0;
--> statement-breakpoint
ALTER TABLE "push_jobs" ADD COLUMN IF NOT EXISTS "priority" smallint NOT NULL DEFAULT 0;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_alert_events_priority_claimable" ON "alert_events" USING btree ("priority" DESC, "id" ASC) WHERE "status" IN ('pending', 'processing');
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_push_jobs_priority_claimable" ON "push_jobs" USING btree ("platform", "priority" DESC, "created_at" ASC, "id" ASC) WHERE "status" IN ('queued', 'failed', 'sending', 'delivering');
