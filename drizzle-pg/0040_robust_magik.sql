CREATE TABLE "ai_analysis_jobs" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"from_date" text NOT NULL,
	"to_date" text NOT NULL,
	"kind" text NOT NULL,
	"question" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"message_count" integer NOT NULL,
	"sampled_message_count" integer NOT NULL,
	"processed_chunks" integer DEFAULT 0 NOT NULL,
	"total_chunks" integer DEFAULT 0 NOT NULL,
	"used_message_count" integer DEFAULT 0 NOT NULL,
	"truncated" integer DEFAULT 0 NOT NULL,
	"model" text,
	"content" text,
	"error" text,
	"created_at" integer NOT NULL,
	"started_at" integer,
	"finished_at" integer,
	"updated_at" integer NOT NULL,
	CONSTRAINT "ai_analysis_jobs_kind_check" CHECK ("ai_analysis_jobs"."kind" in ('summary', 'ask')),
	CONSTRAINT "ai_analysis_jobs_status_check" CHECK ("ai_analysis_jobs"."status" in ('queued', 'running', 'succeeded', 'failed')),
	CONSTRAINT "ai_analysis_jobs_truncated_check" CHECK ("ai_analysis_jobs"."truncated" in (0, 1))
);
--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD CONSTRAINT "ai_analysis_jobs_owner_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD CONSTRAINT "ai_analysis_jobs_group_fk" FOREIGN KEY ("account_id","group_id") REFERENCES "groups"("account_id","group_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "idx_ai_analysis_jobs_owner_updated" ON "ai_analysis_jobs" USING btree ("owner_user_id","updated_at");--> statement-breakpoint
CREATE INDEX "idx_ai_analysis_jobs_status_created" ON "ai_analysis_jobs" USING btree ("status","created_at");
