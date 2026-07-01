ALTER TABLE "history_jobs"
ADD COLUMN "interval_seconds" integer NOT NULL DEFAULT 6;
--> statement-breakpoint
ALTER TABLE "history_jobs"
ADD COLUMN "duration_seconds" integer NOT NULL DEFAULT 0;
