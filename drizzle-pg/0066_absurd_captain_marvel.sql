ALTER TABLE "ai_analysis_jobs" ADD COLUMN "schedule_run_id" text;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD CONSTRAINT "ai_analysis_jobs_schedule_run_id_ai_summary_schedule_runs_id_fk" FOREIGN KEY ("schedule_run_id") REFERENCES "ai_summary_schedule_runs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD CONSTRAINT "uq_ai_analysis_jobs_owner_schedule_run" UNIQUE("owner_user_id","schedule_run_id");
