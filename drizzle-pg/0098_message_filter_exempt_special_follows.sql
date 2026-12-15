CREATE TABLE IF NOT EXISTS "message_filter_settings" (
  "owner_user_id" text PRIMARY KEY NOT NULL,
  "hide_all_system" boolean DEFAULT false NOT NULL,
  "hide_fans_group" boolean DEFAULT false NOT NULL,
  "exempt_special_follows" boolean DEFAULT false NOT NULL,
  "rules_json" text DEFAULT '[]' NOT NULL,
  "updated_at" bigint DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "message_filter_settings" ADD COLUMN IF NOT EXISTS "exempt_special_follows" boolean DEFAULT false NOT NULL;
