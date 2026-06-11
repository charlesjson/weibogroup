CREATE TABLE "keyword_alerts" (
	"id" serial PRIMARY KEY NOT NULL,
	"keyword" text NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "keyword_alerts_keyword_unique" UNIQUE("keyword")
);
