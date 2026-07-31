CREATE TABLE "llm_saved_profiles" (
	"id" text PRIMARY KEY NOT NULL,
	"name" text NOT NULL,
	"provider" text NOT NULL,
	"base_url" text NOT NULL,
	"model" text NOT NULL,
	"api_key" text NOT NULL,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "llm_saved_profiles_provider_check" CHECK ("llm_saved_profiles"."provider" in ('openai', 'deepseek', 'volcengine', 'custom'))
);
--> statement-breakpoint
ALTER TABLE "llm_settings" ADD COLUMN "active_profile_id" text;--> statement-breakpoint
CREATE INDEX "idx_llm_saved_profiles_updated" ON "llm_saved_profiles" USING btree ("updated_at","id");