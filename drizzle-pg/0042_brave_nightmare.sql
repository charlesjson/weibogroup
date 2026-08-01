CREATE TABLE "market_data_settings" (
	"id" integer PRIMARY KEY NOT NULL,
	"enabled" integer DEFAULT 0 NOT NULL,
	"config_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "market_data_settings_singleton_check" CHECK ("market_data_settings"."id" = 1),
	CONSTRAINT "market_data_settings_enabled_check" CHECK ("market_data_settings"."enabled" in (0, 1))
);
