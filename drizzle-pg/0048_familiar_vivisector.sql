ALTER TABLE "accounts" ADD COLUMN "display_order" integer;--> statement-breakpoint
WITH ordered_accounts AS (
  SELECT
    account_id,
    ((row_number() OVER (PARTITION BY owner_user_id ORDER BY updated_at DESC, account_id)) - 1)::int AS display_order
  FROM accounts
)
UPDATE accounts AS a
SET display_order = ordered_accounts.display_order
FROM ordered_accounts
WHERE a.account_id = ordered_accounts.account_id;--> statement-breakpoint
CREATE INDEX "idx_accounts_owner_display_order" ON "accounts" USING btree ("owner_user_id","display_order","account_id");
