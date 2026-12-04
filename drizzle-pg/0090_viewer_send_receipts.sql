CREATE TABLE "viewer_send_receipts" (
	"owner_user_id" text NOT NULL,
	"request_key" text NOT NULL,
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"request_hash" text NOT NULL,
	"operation" text NOT NULL,
	"state" text NOT NULL,
	"result" jsonb,
	"status_code" integer,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL,
	CONSTRAINT "viewer_send_receipts_owner_user_id_request_key_pk" PRIMARY KEY("owner_user_id","request_key")
);
--> statement-breakpoint
CREATE INDEX "idx_viewer_send_unsettled" ON "viewer_send_receipts" USING btree ("state","created_at");