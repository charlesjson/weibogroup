CREATE TABLE "ai_summary_schedule_runs" (
	"id" text PRIMARY KEY NOT NULL,
	"schedule_id" text NOT NULL,
	"run_date" text NOT NULL,
	"summary_date" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"job_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" integer DEFAULT 0 NOT NULL,
	"error" text,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "uq_ai_summary_schedule_runs_schedule_date" UNIQUE("schedule_id","run_date"),
	CONSTRAINT "ai_summary_schedule_runs_status_check" CHECK ("ai_summary_schedule_runs"."status" in ('pending', 'running', 'submitted', 'skipped', 'cancelled'))
);
--> statement-breakpoint
ALTER TABLE "ai_summary_schedule_runs" ADD CONSTRAINT "ai_summary_schedule_runs_schedule_fk" FOREIGN KEY ("schedule_id") REFERENCES "ai_summary_schedules"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_summary_schedule_runs" ADD CONSTRAINT "ai_summary_schedule_runs_job_fk" FOREIGN KEY ("job_id") REFERENCES "ai_analysis_jobs"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_ai_summary_schedule_runs_runnable" ON "ai_summary_schedule_runs" USING btree ("status","next_attempt_at","created_at");--> statement-breakpoint
CREATE INDEX "idx_ai_summary_schedule_runs_schedule_date" ON "ai_summary_schedule_runs" USING btree ("schedule_id","run_date");
