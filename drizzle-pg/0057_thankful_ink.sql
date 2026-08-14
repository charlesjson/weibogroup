CREATE TABLE "ai_prompt_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"name" text NOT NULL,
	"prompt_overlay" text NOT NULL,
	"version" integer DEFAULT 1 NOT NULL,
	"is_default" integer DEFAULT 0 NOT NULL,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "ai_prompt_profiles_name_check" CHECK (length(trim("ai_prompt_profiles"."name")) between 1 and 80),
	CONSTRAINT "ai_prompt_profiles_overlay_check" CHECK (length("ai_prompt_profiles"."prompt_overlay") <= 2000),
	CONSTRAINT "ai_prompt_profiles_version_check" CHECK ("ai_prompt_profiles"."version" >= 1),
	CONSTRAINT "ai_prompt_profiles_default_check" CHECK ("ai_prompt_profiles"."is_default" in (0, 1))
);
--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN "prompt_template_id" text;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN "prompt_template_version" integer;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN "prompt_profile_id" text;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN "prompt_profile_version" integer;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN "prompt_profile_name" text;--> statement-breakpoint
ALTER TABLE "ai_summary_schedules" ADD COLUMN "prompt_profile_id" text;--> statement-breakpoint
UPDATE "ai_analysis_jobs" SET "prompt_template_id" = CASE WHEN "kind" = 'summary' THEN 'conversation.summary.v1' ELSE 'conversation.legacy-ask-routing.v1' END, "prompt_template_version" = 1 WHERE "prompt_template_id" IS NULL OR "prompt_template_version" IS NULL;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ALTER COLUMN "prompt_template_id" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ALTER COLUMN "prompt_template_version" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "telegram_ai_scopes" ADD COLUMN "prompt_profile_id" text;--> statement-breakpoint
ALTER TABLE "ai_prompt_profiles" ADD CONSTRAINT "ai_prompt_profiles_owner_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_prompt_profiles_owner_name_ci" ON "ai_prompt_profiles" USING btree ("owner_user_id",lower("name"));--> statement-breakpoint
CREATE UNIQUE INDEX "uq_ai_prompt_profiles_owner_default" ON "ai_prompt_profiles" USING btree ("owner_user_id") WHERE "ai_prompt_profiles"."is_default" = 1;--> statement-breakpoint
ALTER TABLE "ai_summary_schedules" ADD CONSTRAINT "ai_summary_schedules_prompt_profile_fk" FOREIGN KEY ("prompt_profile_id") REFERENCES "ai_prompt_profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "telegram_ai_scopes" ADD CONSTRAINT "telegram_ai_scopes_prompt_profile_fk" FOREIGN KEY ("prompt_profile_id") REFERENCES "ai_prompt_profiles"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD CONSTRAINT "ai_analysis_jobs_prompt_template_version_check" CHECK ("ai_analysis_jobs"."prompt_template_version" is null or "ai_analysis_jobs"."prompt_template_version" >= 1);--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD CONSTRAINT "ai_analysis_jobs_prompt_profile_version_check" CHECK ("ai_analysis_jobs"."prompt_profile_version" is null or "ai_analysis_jobs"."prompt_profile_version" >= 1);
