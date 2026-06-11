CREATE TABLE "keyword_hits" (
	"id" serial PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"message_id" text NOT NULL,
	"keyword" text NOT NULL,
	"message_time" integer,
	"sender_uid" text,
	"sender_name" text,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "keyword_hits_account_id_group_id_message_id_keyword_unique" UNIQUE("account_id","group_id","message_id","keyword")
);
--> statement-breakpoint
CREATE TABLE "keyword_hit_deliveries" (
	"id" serial PRIMARY KEY NOT NULL,
	"hit_id" integer NOT NULL,
	"bot_id" integer NOT NULL,
	"bot_label" text NOT NULL,
	"source" text DEFAULT '' NOT NULL,
	"target_count" integer DEFAULT 0 NOT NULL,
	"success_count" integer DEFAULT 0 NOT NULL,
	"failure_count" integer DEFAULT 0 NOT NULL,
	"last_error" text,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "keyword_hit_deliveries_hit_id_bot_id_unique" UNIQUE("hit_id","bot_id")
);
--> statement-breakpoint
CREATE INDEX "idx_keyword_hits_keyword_time" ON "keyword_hits" USING btree ("keyword","message_time");
--> statement-breakpoint
CREATE INDEX "idx_keyword_hits_account_group_time" ON "keyword_hits" USING btree ("account_id","group_id","message_time");
--> statement-breakpoint
CREATE INDEX "idx_keyword_hit_deliveries_bot_updated" ON "keyword_hit_deliveries" USING btree ("bot_id","updated_at");
--> statement-breakpoint
CREATE INDEX "idx_keyword_hit_deliveries_hit" ON "keyword_hit_deliveries" USING btree ("hit_id");
