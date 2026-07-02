ALTER TABLE "telegram_bots"
ADD COLUMN IF NOT EXISTS "api_root" text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE "telegram_bots"
ADD COLUMN IF NOT EXISTS "default_target" text NOT NULL DEFAULT '';
--> statement-breakpoint
ALTER TABLE "telegram_bots"
ADD COLUMN IF NOT EXISTS "remarks" text NOT NULL DEFAULT '';
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "push_targets" (
  "id" serial PRIMARY KEY,
  "platform" text NOT NULL,
  "channel_config_id" integer NOT NULL,
  "chat_id" text NOT NULL,
  "chat_type" text NOT NULL DEFAULT '',
  "display_name" text NOT NULL DEFAULT '',
  "username" text NOT NULL DEFAULT '',
  "source" text NOT NULL DEFAULT 'manual',
  "enabled" integer NOT NULL DEFAULT 1,
  "created_at" integer NOT NULL,
  "updated_at" integer NOT NULL,
  CONSTRAINT "uq_push_targets_platform_channel_chat" UNIQUE ("platform", "channel_config_id", "chat_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_push_targets_platform_channel"
ON "push_targets" ("platform", "channel_config_id", "enabled");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "whitelist_grants" (
  "id" serial PRIMARY KEY,
  "platform" text NOT NULL,
  "channel_config_id" integer NOT NULL,
  "chat_id" text NOT NULL,
  "chat_type" text NOT NULL DEFAULT '',
  "display_name" text NOT NULL DEFAULT '',
  "user_id" text NOT NULL DEFAULT '',
  "user_name" text NOT NULL DEFAULT '',
  "level" text NOT NULL DEFAULT 'viewer',
  "source" text NOT NULL DEFAULT 'backend',
  "auth_code_id" integer,
  "enabled" integer NOT NULL DEFAULT 1,
  "verified_at" integer,
  "created_at" integer NOT NULL,
  "updated_at" integer NOT NULL,
  CONSTRAINT "uq_whitelist_grants_platform_channel_chat_user" UNIQUE ("platform", "channel_config_id", "chat_id", "user_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_whitelist_grants_scope"
ON "whitelist_grants" ("platform", "channel_config_id", "chat_id", "enabled");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "auth_codes" (
  "id" serial PRIMARY KEY,
  "code" text NOT NULL UNIQUE,
  "level" text NOT NULL DEFAULT 'admin',
  "note" text NOT NULL DEFAULT '',
  "max_uses" integer NOT NULL DEFAULT 1,
  "used_count" integer NOT NULL DEFAULT 0,
  "expires_at" integer NOT NULL,
  "created_by" text NOT NULL DEFAULT 'admin',
  "created_at" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "monitor_rules" (
  "id" serial PRIMARY KEY,
  "platform" text NOT NULL,
  "channel_config_id" integer NOT NULL,
  "target_id" integer NOT NULL,
  "name" text NOT NULL DEFAULT '',
  "keywords" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "match_type" text NOT NULL DEFAULT 'contains',
  "source_accounts" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "source_groups" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "source_sender_uids" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "source_sender_names" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "template" text NOT NULL DEFAULT '',
  "push_strategy" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "enabled" integer NOT NULL DEFAULT 1,
  "created_by" text NOT NULL DEFAULT 'admin',
  "created_at" integer NOT NULL,
  "updated_at" integer NOT NULL,
  CONSTRAINT "monitor_rules_target_fk" FOREIGN KEY ("target_id") REFERENCES "push_targets"("id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_monitor_rules_platform_channel_enabled"
ON "monitor_rules" ("platform", "channel_config_id", "enabled");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_monitor_rules_target"
ON "monitor_rules" ("target_id");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "rule_hits" (
  "id" serial PRIMARY KEY,
  "rule_id" integer NOT NULL,
  "account_id" text NOT NULL,
  "group_id" text NOT NULL,
  "message_id" text NOT NULL,
  "matched_keyword" text NOT NULL DEFAULT '',
  "message_time" integer,
  "sender_uid" text,
  "sender_name" text,
  "created_at" integer NOT NULL,
  CONSTRAINT "uq_rule_hits_rule_message_keyword" UNIQUE ("rule_id", "account_id", "group_id", "message_id", "matched_keyword"),
  CONSTRAINT "rule_hits_rule_fk" FOREIGN KEY ("rule_id") REFERENCES "monitor_rules"("id") ON DELETE CASCADE,
  CONSTRAINT "rule_hits_message_fk" FOREIGN KEY ("account_id", "group_id", "message_id") REFERENCES "messages"("account_id", "group_id", "message_id") ON UPDATE CASCADE ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_rule_hits_rule_time"
ON "rule_hits" ("rule_id", "message_time");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "push_jobs" (
  "id" serial PRIMARY KEY,
  "alert_event_id" integer,
  "platform" text NOT NULL,
  "channel_config_id" integer NOT NULL,
  "rule_id" integer,
  "target_chat" text NOT NULL,
  "rule_hit_ids" integer[] NOT NULL DEFAULT '{}',
  "alert_json" text NOT NULL,
  "template" text,
  "status" text NOT NULL DEFAULT 'queued',
  "attempts" integer NOT NULL DEFAULT 0,
  "next_retry_at" integer,
  "last_error" text,
  "claimed_at" integer,
  "sent_at" integer,
  "created_at" integer NOT NULL,
  "updated_at" integer NOT NULL,
  CONSTRAINT "uq_push_jobs_alert_rule_target" UNIQUE ("alert_event_id", "rule_id", "target_chat"),
  CONSTRAINT "push_jobs_alert_event_fk" FOREIGN KEY ("alert_event_id") REFERENCES "alert_events"("id") ON DELETE CASCADE,
  CONSTRAINT "push_jobs_rule_fk" FOREIGN KEY ("rule_id") REFERENCES "monitor_rules"("id") ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_push_jobs_platform_status_retry"
ON "push_jobs" ("platform", "status", "next_retry_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_push_jobs_platform_channel_created"
ON "push_jobs" ("platform", "channel_config_id", "created_at");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "activity_logs" (
  "id" serial PRIMARY KEY,
  "kind" text NOT NULL,
  "platform" text NOT NULL DEFAULT '',
  "channel_config_id" integer NOT NULL DEFAULT 0,
  "chat_id" text NOT NULL DEFAULT '',
  "user_id" text NOT NULL DEFAULT '',
  "action" text NOT NULL,
  "detail_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_activity_logs_kind_created"
ON "activity_logs" ("kind", "created_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_activity_logs_chat_created"
ON "activity_logs" ("chat_id", "created_at");
