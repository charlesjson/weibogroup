CREATE TABLE "post_reads" (
	"id" text PRIMARY KEY NOT NULL,
	"account_id" text NOT NULL,
	"owner_user_id" text NOT NULL,
	"url" text NOT NULL,
	"status" text NOT NULL,
	"expires_at" integer NOT NULL,
	"result" jsonb,
	"error" text
);
--> statement-breakpoint
ALTER TABLE "post_reads" ADD CONSTRAINT "post_reads_account_id_accounts_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("account_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
ALTER TABLE "post_reads" ADD CONSTRAINT "post_reads_owner_user_id_app_users_id_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "uq_post_reads_active" ON "post_reads" USING btree ("account_id","owner_user_id","url") WHERE "post_reads"."status" in ('pending','running');--> statement-breakpoint
CREATE INDEX "idx_post_reads_expiry" ON "post_reads" USING btree ("expires_at");