ALTER TABLE "llm_saved_profiles" DROP CONSTRAINT "llm_saved_profiles_provider_check";--> statement-breakpoint
ALTER TABLE "llm_settings" DROP CONSTRAINT "llm_settings_provider_check";--> statement-breakpoint
ALTER TABLE "llm_saved_profiles" ADD CONSTRAINT "llm_saved_profiles_provider_check" CHECK ("llm_saved_profiles"."provider" in ('openai', 'deepseek', 'volcengine', 'opencodego', 'custom'));--> statement-breakpoint
ALTER TABLE "llm_settings" ADD CONSTRAINT "llm_settings_provider_check" CHECK ("llm_settings"."provider" in ('openai', 'deepseek', 'volcengine', 'opencodego', 'custom'));