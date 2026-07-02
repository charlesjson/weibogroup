CREATE TABLE IF NOT EXISTS "discord_configs" (
  "id" serial PRIMARY KEY,
  "label" text NOT NULL,
  "bot_token" text NOT NULL,
  "application_id" text NOT NULL DEFAULT '',
  "enabled" integer NOT NULL DEFAULT 1,
  "proxy_type" text NOT NULL DEFAULT '',
  "proxy_host" text NOT NULL DEFAULT '',
  "proxy_port" integer NOT NULL DEFAULT 0,
  "proxy_username" text NOT NULL DEFAULT '',
  "proxy_password" text NOT NULL DEFAULT '',
  "api_base" text NOT NULL DEFAULT '',
  "default_target" text NOT NULL DEFAULT '',
  "remarks" text NOT NULL DEFAULT '',
  "created_at" integer NOT NULL,
  "updated_at" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_discord_configs_enabled"
ON "discord_configs" ("enabled");
