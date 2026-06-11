ALTER TABLE "telegram_bots" ADD COLUMN "target_chats" text DEFAULT '' NOT NULL;
ALTER TABLE "telegram_bots" ADD COLUMN "keywords" text DEFAULT '' NOT NULL;
ALTER TABLE "telegram_bots" ADD COLUMN "message_template" text DEFAULT '' NOT NULL;
UPDATE "telegram_bots" SET "target_chats" = "chat_id" WHERE "target_chats" = '' AND "chat_id" <> '';
