DROP TABLE IF EXISTS "settings";

CREATE TABLE "telegram_bots" (
	"id" serial PRIMARY KEY NOT NULL,
	"label" text NOT NULL,
	"bot_token" text NOT NULL,
	"chat_id" text NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"proxy_type" text DEFAULT '' NOT NULL,
	"proxy_host" text DEFAULT '' NOT NULL,
	"proxy_port" integer DEFAULT 0 NOT NULL,
	"proxy_username" text DEFAULT '' NOT NULL,
	"proxy_password" text DEFAULT '' NOT NULL,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL
);
