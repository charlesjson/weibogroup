ALTER TABLE "ai_analysis_jobs" ADD COLUMN "write_started_at" integer;
--> statement-breakpoint
-- Earlier workers did not record external sends. Their interrupted write-
-- capable executions cannot safely be replayed after this upgrade.
UPDATE "ai_analysis_jobs"
SET "status" = 'failed', "claim_token" = NULL,
    "finished_at" = extract(epoch from now())::integer,
    "updated_at" = extract(epoch from now())::integer,
    "error_code" = 'AI_WRITE_RESULT_UNCERTAIN',
    "error" = 'This interrupted job was started by an older worker without a send checkpoint. Check the group before submitting another request.'
WHERE "kind" = 'ask' AND "allow_send" = 1 AND "run_attempts" > 0
  AND "status" IN ('queued', 'running');
