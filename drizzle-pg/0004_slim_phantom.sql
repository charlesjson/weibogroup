ALTER TABLE "telegram_bots" ADD COLUMN "filter_accounts" text DEFAULT '' NOT NULL;
ALTER TABLE "telegram_bots" ADD COLUMN "filter_groups" text DEFAULT '' NOT NULL;
