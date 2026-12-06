CREATE TABLE IF NOT EXISTS "direct_message_threads" (
  "account_id" text NOT NULL REFERENCES "accounts"("account_id") ON DELETE CASCADE,
  "peer_uid" text NOT NULL,
  "peer_screen_name" text NOT NULL DEFAULT '',
  "peer_avatar_url" text NOT NULL DEFAULT '',
  "peer_verified" integer NOT NULL DEFAULT 0,
  "peer_description" text NOT NULL DEFAULT '',
  "last_message_id" text,
  "last_message_text" text NOT NULL DEFAULT '',
  "last_message_time" bigint NOT NULL DEFAULT 0,
  "unread_count" integer NOT NULL DEFAULT 0,
  "read_message_id" text,
  "tracked" integer NOT NULL DEFAULT 1,
  "message_count" integer NOT NULL DEFAULT 0,
  "synced_at" bigint NOT NULL DEFAULT 0,
  "created_at" bigint NOT NULL,
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("account_id", "peer_uid")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_dm_threads_account_recent"
  ON "direct_message_threads" ("account_id", "last_message_time" DESC, "peer_uid");
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "direct_messages" (
  "account_id" text NOT NULL,
  "peer_uid" text NOT NULL,
  "message_id" text NOT NULL,
  "sender_uid" text NOT NULL,
  "sender_name" text NOT NULL DEFAULT '',
  "sender_avatar_url" text NOT NULL DEFAULT '',
  "recipient_uid" text NOT NULL DEFAULT '',
  "content" text NOT NULL DEFAULT '',
  "message_time" bigint NOT NULL DEFAULT 0,
  "media_type" integer NOT NULL DEFAULT 0,
  "assets_json" jsonb NOT NULL DEFAULT '[]'::jsonb,
  "raw_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" bigint NOT NULL,
  "updated_at" bigint NOT NULL,
  PRIMARY KEY ("account_id", "peer_uid", "message_id"),
  FOREIGN KEY ("account_id", "peer_uid") REFERENCES "direct_message_threads"("account_id", "peer_uid") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_dm_messages_thread_order"
  ON "direct_messages" ("account_id", "peer_uid", length("message_id") DESC, "message_id" DESC);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_dm_messages_content_trgm"
  ON "direct_messages" USING gin ("content" gin_trgm_ops);
