CREATE TABLE "quote_repair_jobs" (
	"id" serial PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"message_id" text NOT NULL,
	"revision" integer DEFAULT 0 NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_run_at" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "quote_revision" bigint DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "quote_repair_jobs" ADD CONSTRAINT "quote_repair_message_fk" FOREIGN KEY ("account_id","group_id","message_id") REFERENCES "messages"("account_id","group_id","message_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_quote_repair_message" ON "quote_repair_jobs" USING btree ("account_id","group_id","message_id");--> statement-breakpoint
CREATE INDEX "idx_quote_repair_due" ON "quote_repair_jobs" USING btree ("next_run_at","id");
