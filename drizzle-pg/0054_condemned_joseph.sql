CREATE TABLE "ai_job_publications" (
	"id" serial PRIMARY KEY NOT NULL,
	"job_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"platform" text NOT NULL,
	"channel_config_id" integer NOT NULL,
	"target_chat" text NOT NULL,
	"reply_to_message_id" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_chunk_index" integer DEFAULT 0 NOT NULL,
	"claim_token" text,
	"claimed_at" integer,
	"next_retry_at" integer,
	"last_error" text,
	"sent_at" integer,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "uq_ai_job_publications_destination" UNIQUE("job_id","platform","channel_config_id","target_chat"),
	CONSTRAINT "ai_job_publications_platform_check" CHECK ("ai_job_publications"."platform" in ('telegram')),
	CONSTRAINT "ai_job_publications_status_check" CHECK ("ai_job_publications"."status" in ('queued', 'sending', 'delivering', 'sent', 'failed', 'dead')),
	CONSTRAINT "ai_job_publications_next_chunk_check" CHECK ("ai_job_publications"."next_chunk_index" >= 0)
);
--> statement-breakpoint
CREATE TABLE "telegram_ai_scopes" (
	"id" serial PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"channel_config_id" integer NOT NULL,
	"telegram_chat_id" text NOT NULL,
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "uq_telegram_ai_scopes_chat" UNIQUE("channel_config_id","telegram_chat_id")
);
--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN "allow_send" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN "claim_token" text;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN "run_attempts" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD CONSTRAINT "uq_ai_analysis_jobs_owner_id" UNIQUE("id","owner_user_id");--> statement-breakpoint
ALTER TABLE "ai_job_publications" ADD CONSTRAINT "ai_job_publications_job_fk" FOREIGN KEY ("job_id","owner_user_id") REFERENCES "ai_analysis_jobs"("id","owner_user_id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_job_publications" ADD CONSTRAINT "ai_job_publications_owner_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_ai_scopes" ADD CONSTRAINT "telegram_ai_scopes_owner_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_ai_scopes" ADD CONSTRAINT "telegram_ai_scopes_group_fk" FOREIGN KEY ("account_id","group_id") REFERENCES "groups"("account_id","group_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "idx_ai_job_publications_claim" ON "ai_job_publications" USING btree ("platform","status","next_retry_at","created_at");--> statement-breakpoint
CREATE INDEX "idx_ai_job_publications_owner" ON "ai_job_publications" USING btree ("owner_user_id","created_at");--> statement-breakpoint
CREATE INDEX "idx_telegram_ai_scopes_owner" ON "telegram_ai_scopes" USING btree ("owner_user_id","channel_config_id");--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD CONSTRAINT "ai_analysis_jobs_allow_send_check" CHECK ("ai_analysis_jobs"."allow_send" in (0, 1));--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD CONSTRAINT "ai_analysis_jobs_run_attempts_check" CHECK ("ai_analysis_jobs"."run_attempts" >= 0);
