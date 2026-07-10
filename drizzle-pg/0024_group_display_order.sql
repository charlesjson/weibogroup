ALTER TABLE "groups"
ADD COLUMN "display_order" integer;

CREATE INDEX "idx_groups_account_display_order"
ON "groups" ("account_id", "display_order");
