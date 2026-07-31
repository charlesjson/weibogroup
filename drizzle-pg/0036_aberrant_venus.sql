CREATE TABLE "llm_settings" (
	"id" integer PRIMARY KEY NOT NULL,
	"enabled" integer DEFAULT 0 NOT NULL,
	"provider" text DEFAULT 'openai' NOT NULL,
	"profiles_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "llm_settings_singleton_check" CHECK ("llm_settings"."id" = 1),
	CONSTRAINT "llm_settings_provider_check" CHECK ("llm_settings"."provider" in ('openai', 'deepseek', 'volcengine', 'custom'))
);
