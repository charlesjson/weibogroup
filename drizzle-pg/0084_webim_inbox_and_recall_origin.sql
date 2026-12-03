CREATE TABLE "webim_inbox" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"digest" text NOT NULL,
	"payload" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_at" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "recall_placeholder" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "webim_inbox" ADD CONSTRAINT "webim_inbox_group_fk" FOREIGN KEY ("account_id","group_id") REFERENCES "groups"("account_id","group_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_webim_inbox_event" ON "webim_inbox" USING btree ("account_id","group_id","digest");--> statement-breakpoint
CREATE INDEX "idx_webim_inbox_due" ON "webim_inbox" USING btree ("account_id","group_id","next_at","id") WHERE attempts < 12;
--> statement-breakpoint
-- Recognizable historical placeholders can be completed if the original arrives later.
UPDATE messages SET recall_placeholder=1, is_recalled=1
WHERE message_type=344 AND is_system=1
  AND concat_ws(' ',content,raw_json->>'template',raw_json->>'content_template') ~* '(撤回.{0,20}消息|\mrecall(ed)?\M)';

--> statement-breakpoint
-- A zero catch-up target was an empty-poll sentinel, never a message.
-- Terminate only these impossible jobs; do not alter any nonzero history bounds.
UPDATE history_jobs SET status='failed',completion_reason='error',error='Invalid legacy catch-up target 0',
  lease_owner=NULL,lease_expires_at=NULL,claim_generation=claim_generation+1,
  updated_at=extract(epoch from now())::int,finished_at=extract(epoch from now())::int
WHERE job_kind='catchup' AND target_mid='0' AND status IN ('queued','running','paused','canceling');
