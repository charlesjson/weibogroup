CREATE TABLE "message_recalls" (
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"message_id" text NOT NULL,
	CONSTRAINT "message_recalls_account_id_group_id_message_id_pk" PRIMARY KEY("account_id","group_id","message_id")
);
--> statement-breakpoint
ALTER TABLE "account_onboarding_sessions" ADD COLUMN "target_account_id" text;--> statement-breakpoint
ALTER TABLE "account_onboarding_sessions" ADD COLUMN "target_uid" text;--> statement-breakpoint
ALTER TABLE "accounts" ADD COLUMN "session_generation" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "groups" ADD COLUMN "last_poll_at" integer;--> statement-breakpoint
ALTER TABLE "message_recalls" ADD CONSTRAINT "message_recalls_group_fk" FOREIGN KEY ("account_id","group_id") REFERENCES "groups"("account_id","group_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "account_onboarding_sessions" ADD CONSTRAINT "account_onboarding_sessions_target_account_id_accounts_account_id_fk" FOREIGN KEY ("target_account_id") REFERENCES "accounts"("account_id") ON DELETE cascade ON UPDATE cascade;