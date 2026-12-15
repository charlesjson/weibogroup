-- Widen LLM provider constraints for Magpie-inspired provider templates,
-- add per-profile multi-model metadata & enable toggle, and persist per-job
-- model/reasoning overrides and reasoning traces on ai_analysis_jobs.

ALTER TABLE "llm_settings" DROP CONSTRAINT IF EXISTS "llm_settings_provider_check";--> statement-breakpoint
ALTER TABLE "llm_settings" ADD CONSTRAINT "llm_settings_provider_check" CHECK (length(btrim("provider")) > 0);--> statement-breakpoint
ALTER TABLE "llm_saved_profiles" DROP CONSTRAINT IF EXISTS "llm_saved_profiles_provider_check";--> statement-breakpoint
ALTER TABLE "llm_saved_profiles" ADD CONSTRAINT "llm_saved_profiles_provider_check" CHECK (length(btrim("provider")) > 0);--> statement-breakpoint
ALTER TABLE "llm_saved_profiles" ADD COLUMN IF NOT EXISTS "template_id" text;--> statement-breakpoint
ALTER TABLE "llm_saved_profiles" ADD COLUMN IF NOT EXISTS "enabled" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'llm_saved_profiles_enabled_check') THEN
		ALTER TABLE "llm_saved_profiles" ADD CONSTRAINT "llm_saved_profiles_enabled_check" CHECK ("enabled" IN (0, 1));
	END IF;
END $$;--> statement-breakpoint
ALTER TABLE "llm_saved_profiles" ADD COLUMN IF NOT EXISTS "models_json" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
UPDATE "llm_saved_profiles"
SET "template_id" = "provider"
WHERE "template_id" IS NULL;--> statement-breakpoint
UPDATE "llm_saved_profiles"
SET "models_json" = jsonb_build_array(
	jsonb_build_object(
		'id', btrim("model"),
		'enabled', true,
		'protocol', "protocol"
	)
)
WHERE "models_json" = '[]'::jsonb
	AND length(btrim("model")) > 0;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN IF NOT EXISTS "profile_id" text;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN IF NOT EXISTS "reasoning_effort" text;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN IF NOT EXISTS "reasoning_content" text;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN IF NOT EXISTS "params_json" jsonb;--> statement-breakpoint
ALTER TABLE "ai_analysis_jobs" ADD COLUMN IF NOT EXISTS "thinking_duration_ms" integer;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_ai_analysis_jobs_owner_created" ON "ai_analysis_jobs" USING btree ("owner_user_id","created_at" DESC);
