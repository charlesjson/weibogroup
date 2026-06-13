CREATE TABLE IF NOT EXISTS "alert_events" (
	"id" serial PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"message_id" text NOT NULL,
	"source" text DEFAULT '' NOT NULL,
	"payload_json" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"error" text,
	"claimed_at" integer,
	"processed_at" integer,
	"created_at" integer NOT NULL,
	CONSTRAINT "uq_alert_events_msg" UNIQUE("account_id","group_id","message_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_alert_events_status" ON "alert_events" USING btree ("status");
--> statement-breakpoint
CREATE TABLE "telegram_routes" (
	"id" serial PRIMARY KEY NOT NULL,
	"bot_id" integer NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"target_chats" text DEFAULT '' NOT NULL,
	"keywords" text DEFAULT '' NOT NULL,
	"message_template" text DEFAULT '' NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"filter_accounts" text DEFAULT '' NOT NULL,
	"filter_groups" text DEFAULT '' NOT NULL,
	"filter_sender_uids" text DEFAULT '' NOT NULL,
	"filter_sender_names" text DEFAULT '' NOT NULL,
	"command_managed" integer DEFAULT 0 NOT NULL,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_telegram_routes_bot_updated" ON "telegram_routes" USING btree ("bot_id","updated_at");
--> statement-breakpoint
CREATE INDEX "idx_telegram_routes_enabled" ON "telegram_routes" USING btree ("enabled");
--> statement-breakpoint
ALTER TABLE "telegram_routes"
ADD CONSTRAINT "telegram_routes_bot_fk"
FOREIGN KEY ("bot_id")
REFERENCES "telegram_bots"("id")
ON DELETE CASCADE;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "telegram_jobs" (
	"id" serial PRIMARY KEY NOT NULL,
	"alert_event_id" integer,
	"route_id" integer,
	"bot_id" integer NOT NULL,
	"target_chat" text NOT NULL,
	"keywords" text[] DEFAULT '{}' NOT NULL,
	"keyword_hit_ids" integer[] DEFAULT '{}' NOT NULL,
	"alert_json" text NOT NULL,
	"template" text,
	"status" text DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_retry_at" integer,
	"last_error" text,
	"claimed_at" integer,
	"sent_at" integer,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_telegram_jobs_status_retry" ON "telegram_jobs" USING btree ("status","next_retry_at");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_telegram_jobs_bot_created" ON "telegram_jobs" USING btree ("bot_id","created_at");
--> statement-breakpoint
ALTER TABLE "telegram_jobs" ADD COLUMN IF NOT EXISTS "alert_event_id" integer;
--> statement-breakpoint
ALTER TABLE "telegram_jobs" ADD COLUMN IF NOT EXISTS "route_id" integer;
--> statement-breakpoint
ALTER TABLE "telegram_jobs" ADD COLUMN IF NOT EXISTS "keyword_hit_ids" integer[] DEFAULT '{}' NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "uq_telegram_jobs_alert_route_target" ON "telegram_jobs" USING btree ("alert_event_id","route_id","target_chat");
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'telegram_jobs_alert_event_fk'
  ) THEN
    ALTER TABLE "telegram_jobs"
    ADD CONSTRAINT "telegram_jobs_alert_event_fk"
    FOREIGN KEY ("alert_event_id")
    REFERENCES "alert_events"("id")
    ON DELETE CASCADE;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'telegram_jobs_route_fk'
  ) THEN
    ALTER TABLE "telegram_jobs"
    ADD CONSTRAINT "telegram_jobs_route_fk"
    FOREIGN KEY ("route_id")
    REFERENCES "telegram_routes"("id")
    ON DELETE CASCADE;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'telegram_jobs_bot_fk'
  ) THEN
    ALTER TABLE "telegram_jobs"
    ADD CONSTRAINT "telegram_jobs_bot_fk"
    FOREIGN KEY ("bot_id")
    REFERENCES "telegram_bots"("id")
    ON DELETE CASCADE;
  END IF;
END $$;
--> statement-breakpoint
INSERT INTO "telegram_routes" (
	"bot_id",
	"label",
	"target_chats",
	"keywords",
	"message_template",
	"enabled",
	"filter_accounts",
	"filter_groups",
	"filter_sender_uids",
	"filter_sender_names",
	"command_managed",
	"created_at",
	"updated_at"
)
SELECT
	"id",
	COALESCE(NULLIF("label", ''), '默认规则'),
	COALESCE(NULLIF("target_chats", ''), "chat_id"),
	"keywords",
	"message_template",
	"enabled",
	"filter_accounts",
	"filter_groups",
	'',
	'',
	1,
	"created_at",
	"updated_at"
FROM "telegram_bots" b
WHERE NOT EXISTS (
	SELECT 1 FROM "telegram_routes" r WHERE r."bot_id" = b."id"
);
