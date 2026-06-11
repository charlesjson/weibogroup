CREATE TABLE IF NOT EXISTS keyword_alerts (
  id serial PRIMARY KEY NOT NULL,
  keyword text NOT NULL UNIQUE,
  enabled integer DEFAULT 1 NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS keyword_hits (
  id serial PRIMARY KEY NOT NULL,
  account_id text NOT NULL,
  group_id text NOT NULL,
  message_id text NOT NULL,
  keyword text NOT NULL,
  message_time integer,
  sender_uid text,
  sender_name text,
  created_at integer NOT NULL,
  updated_at integer NOT NULL,
  UNIQUE(account_id, group_id, message_id, keyword)
);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS keyword_hit_deliveries (
  id serial PRIMARY KEY NOT NULL,
  hit_id integer NOT NULL,
  bot_id integer NOT NULL,
  bot_label text NOT NULL,
  source text DEFAULT '' NOT NULL,
  target_count integer DEFAULT 0 NOT NULL,
  success_count integer DEFAULT 0 NOT NULL,
  failure_count integer DEFAULT 0 NOT NULL,
  last_error text,
  created_at integer NOT NULL,
  updated_at integer NOT NULL,
  UNIQUE(hit_id, bot_id)
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_keyword_hits_keyword_time
ON keyword_hits (keyword, message_time);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_keyword_hits_account_group_time
ON keyword_hits (account_id, group_id, message_time);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_keyword_hit_deliveries_bot_updated
ON keyword_hit_deliveries (bot_id, updated_at);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idx_keyword_hit_deliveries_hit
ON keyword_hit_deliveries (hit_id);
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS telegram_bots (
  id serial PRIMARY KEY NOT NULL,
  label text NOT NULL,
  bot_token text NOT NULL,
  chat_id text NOT NULL,
  enabled integer DEFAULT 1 NOT NULL,
  proxy_type text DEFAULT '' NOT NULL,
  proxy_host text DEFAULT '' NOT NULL,
  proxy_port integer DEFAULT 0 NOT NULL,
  proxy_username text DEFAULT '' NOT NULL,
  proxy_password text DEFAULT '' NOT NULL,
  filter_accounts text DEFAULT '' NOT NULL,
  filter_groups text DEFAULT '' NOT NULL,
  target_chats text DEFAULT '' NOT NULL,
  keywords text DEFAULT '' NOT NULL,
  message_template text DEFAULT '' NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE telegram_bots
ADD COLUMN IF NOT EXISTS filter_accounts text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE telegram_bots
ADD COLUMN IF NOT EXISTS filter_groups text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE telegram_bots
ADD COLUMN IF NOT EXISTS target_chats text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE telegram_bots
ADD COLUMN IF NOT EXISTS keywords text DEFAULT '' NOT NULL;
--> statement-breakpoint
ALTER TABLE telegram_bots
ADD COLUMN IF NOT EXISTS message_template text DEFAULT '' NOT NULL;
--> statement-breakpoint
UPDATE telegram_bots
SET target_chats = chat_id
WHERE target_chats = '' AND chat_id <> '';
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'keyword_hits_message_fk'
  ) THEN
    ALTER TABLE keyword_hits
    ADD CONSTRAINT keyword_hits_message_fk
    FOREIGN KEY (account_id, group_id, message_id)
    REFERENCES messages(account_id, group_id, message_id)
    ON UPDATE CASCADE
    ON DELETE CASCADE;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'keyword_hit_deliveries_hit_fk'
  ) THEN
    ALTER TABLE keyword_hit_deliveries
    ADD CONSTRAINT keyword_hit_deliveries_hit_fk
    FOREIGN KEY (hit_id)
    REFERENCES keyword_hits(id)
    ON DELETE CASCADE;
  END IF;
END $$;
--> statement-breakpoint
DO $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM pg_constraint WHERE conname = 'keyword_hit_deliveries_bot_fk'
  ) THEN
    ALTER TABLE keyword_hit_deliveries
    ADD CONSTRAINT keyword_hit_deliveries_bot_fk
    FOREIGN KEY (bot_id)
    REFERENCES telegram_bots(id)
    ON UPDATE CASCADE;
  END IF;
END $$;
