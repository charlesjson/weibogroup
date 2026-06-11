CREATE TABLE IF NOT EXISTS keyword_alerts (
  id serial PRIMARY KEY NOT NULL,
  keyword text NOT NULL UNIQUE,
  enabled integer DEFAULT 1 NOT NULL,
  created_at integer NOT NULL,
  updated_at integer NOT NULL
);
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
