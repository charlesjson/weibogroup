CREATE TABLE "viewer_account_instances" (
	"account_id" text PRIMARY KEY NOT NULL,
	"instance_id" uuid DEFAULT gen_random_uuid() NOT NULL,
	"initial_xmin" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "viewer_account_purges" (
	"operation_id" uuid PRIMARY KEY NOT NULL,
	"instance_id" uuid,
	"owner_user_id" text NOT NULL,
	"account_id" text NOT NULL,
	"profile_dir" text NOT NULL,
	"stamp" bigint NOT NULL,
	"result" jsonb,
	"settled" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
ALTER TABLE "viewer_account_instances" ADD CONSTRAINT "viewer_account_instances_account_id_accounts_account_id_fk" FOREIGN KEY ("account_id") REFERENCES "accounts"("account_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "idx_viewer_purges_owner_account" ON "viewer_account_purges" USING btree ("owner_user_id","account_id");--> statement-breakpoint
CREATE INDEX "idx_viewer_purges_pending_profile" ON "viewer_account_purges" USING btree ("profile_dir") WHERE not settled;
--> statement-breakpoint
-- Preserve evidence for pending pre-0089 filesystem journals, without updating
-- the existing account tuple. Future ordinary updates retain the same UUID.
LOCK TABLE accounts IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
INSERT INTO viewer_account_instances(account_id, initial_xmin)
SELECT account_id, xmin::text FROM accounts;
--> statement-breakpoint
CREATE FUNCTION register_viewer_account_instance() RETURNS trigger
LANGUAGE plpgsql SET search_path FROM CURRENT AS $$
BEGIN
  INSERT INTO viewer_account_instances(account_id, initial_xmin)
  VALUES (NEW.account_id, NEW.xmin::text);
  RETURN NULL;
END
$$;
--> statement-breakpoint
CREATE TRIGGER register_viewer_account_instance AFTER INSERT ON accounts
FOR EACH ROW EXECUTE FUNCTION register_viewer_account_instance();
