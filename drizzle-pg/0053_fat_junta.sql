CREATE TABLE "monitor_rule_destinations" (
	"id" serial PRIMARY KEY NOT NULL,
	"owner_user_id" text NOT NULL,
	"platform" text NOT NULL,
	"rule_id" integer NOT NULL,
	"target_id" integer NOT NULL,
	"template" text DEFAULT '' NOT NULL,
	"push_strategy" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"enabled" integer DEFAULT 1 NOT NULL,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "uq_monitor_rule_destinations_rule_target" UNIQUE("rule_id","target_id")
);
--> statement-breakpoint
ALTER TABLE "push_jobs" DROP CONSTRAINT "uq_push_jobs_alert_rule_target";--> statement-breakpoint
ALTER TABLE "monitor_rules" DROP CONSTRAINT "monitor_rules_target_scope_fk";
--> statement-breakpoint
ALTER TABLE "monitor_rules" DROP CONSTRAINT "monitor_rules_channel_scope_fk";
--> statement-breakpoint
DROP INDEX "idx_monitor_rules_platform_channel_enabled";--> statement-breakpoint
DROP INDEX "idx_monitor_rules_target";--> statement-breakpoint
ALTER TABLE "monitor_rules" ADD CONSTRAINT "uq_monitor_rules_destination_scope" UNIQUE("id","owner_user_id","platform");--> statement-breakpoint
ALTER TABLE "push_targets" ADD CONSTRAINT "uq_push_targets_destination_scope" UNIQUE("id","owner_user_id","platform");--> statement-breakpoint
ALTER TABLE "push_jobs" ADD COLUMN "destination_id" integer;--> statement-breakpoint
ALTER TABLE "monitor_rule_destinations" ADD CONSTRAINT "monitor_rule_destinations_rule_scope_fk" FOREIGN KEY ("rule_id","owner_user_id","platform") REFERENCES "monitor_rules"("id","owner_user_id","platform") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "monitor_rule_destinations" ADD CONSTRAINT "monitor_rule_destinations_target_scope_fk" FOREIGN KEY ("target_id","owner_user_id","platform") REFERENCES "push_targets"("id","owner_user_id","platform") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "idx_monitor_rule_destinations_rule_enabled" ON "monitor_rule_destinations" USING btree ("rule_id","enabled");--> statement-breakpoint
CREATE INDEX "idx_monitor_rule_destinations_target" ON "monitor_rule_destinations" USING btree ("target_id");--> statement-breakpoint

-- Convert every legacy rule's single embedded destination before removing the
-- old columns. Existing rule ids and hit history remain unchanged.
INSERT INTO "monitor_rule_destinations" (
	"owner_user_id", "platform", "rule_id", "target_id", "template",
	"push_strategy", "enabled", "created_at", "updated_at"
)
SELECT
	"owner_user_id", "platform", "id", "target_id", "template",
	"push_strategy", 1, "created_at", "updated_at"
FROM "monitor_rules";
--> statement-breakpoint

-- Link historical jobs where the original target still exists. Jobs whose
-- rule/target was already deleted deliberately keep a NULL destination id and
-- remain available as immutable delivery history.
UPDATE "push_jobs" job
SET "destination_id" = destination."id"
FROM "monitor_rule_destinations" destination
INNER JOIN "push_targets" target ON target."id" = destination."target_id"
WHERE job."rule_id" = destination."rule_id"
  AND job."platform" = target."platform"
  AND job."channel_config_id" = target."channel_config_id"
  AND job."target_chat" = target."chat_id";
--> statement-breakpoint

ALTER TABLE "push_jobs" ADD CONSTRAINT "push_jobs_destination_fk" FOREIGN KEY ("destination_id") REFERENCES "monitor_rule_destinations"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "idx_monitor_rules_platform_enabled" ON "monitor_rules" USING btree ("platform","enabled");--> statement-breakpoint
ALTER TABLE "push_jobs" ADD CONSTRAINT "uq_push_jobs_alert_destination" UNIQUE("alert_event_id","destination_id");--> statement-breakpoint
ALTER TABLE "monitor_rules" DROP COLUMN "channel_config_id";--> statement-breakpoint
ALTER TABLE "monitor_rules" DROP COLUMN "target_id";--> statement-breakpoint
ALTER TABLE "monitor_rules" DROP COLUMN "template";--> statement-breakpoint
ALTER TABLE "monitor_rules" DROP COLUMN "push_strategy";
