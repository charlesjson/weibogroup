CREATE TABLE "weibo_emoji_assets" (
	"filename" text PRIMARY KEY NOT NULL,
	"source_url" text NOT NULL,
	"content_type" text NOT NULL,
	"data" "bytea" NOT NULL,
	"fetched_at" integer NOT NULL,
	CONSTRAINT "weibo_emoji_assets_filename_check" CHECK ("weibo_emoji_assets"."filename" ~* '^[A-Za-z0-9][A-Za-z0-9._-]{0,158}\.(png|gif)$'),
	CONSTRAINT "weibo_emoji_assets_content_type_check" CHECK ("weibo_emoji_assets"."content_type" in ('image/png', 'image/gif'))
);
--> statement-breakpoint
CREATE INDEX "idx_weibo_emoji_assets_fetched" ON "weibo_emoji_assets" USING btree ("fetched_at");
