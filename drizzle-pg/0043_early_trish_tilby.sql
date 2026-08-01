CREATE TABLE "ai_summary_schedules" (
	"id" text PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"time_zone" text NOT NULL,
	"scheduled_time" text DEFAULT '00:10' NOT NULL,
	"prompt" text,
	"next_run_date" text NOT NULL,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "ai_summary_schedules_enabled_check" CHECK ("ai_summary_schedules"."enabled" in (0, 1)),
	CONSTRAINT "ai_summary_schedules_time_check" CHECK ("ai_summary_schedules"."scheduled_time" ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$')
);
--> statement-breakpoint
ALTER TABLE "ai_summary_schedules" ADD CONSTRAINT "ai_summary_schedules_owner_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "ai_summary_schedules" ADD CONSTRAINT "ai_summary_schedules_group_fk" FOREIGN KEY ("account_id","group_id") REFERENCES "groups"("account_id","group_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "idx_ai_summary_schedules_owner_updated" ON "ai_summary_schedules" USING btree ("owner_user_id","updated_at","id");--> statement-breakpoint
CREATE INDEX "idx_ai_summary_schedules_due" ON "ai_summary_schedules" USING btree ("enabled","next_run_date");
