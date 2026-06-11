ALTER TABLE "keyword_hits"
ADD CONSTRAINT "keyword_hits_message_fk"
FOREIGN KEY ("account_id", "group_id", "message_id")
REFERENCES "messages"("account_id", "group_id", "message_id")
ON UPDATE CASCADE
ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "keyword_hit_deliveries"
ADD CONSTRAINT "keyword_hit_deliveries_hit_fk"
FOREIGN KEY ("hit_id")
REFERENCES "keyword_hits"("id")
ON DELETE CASCADE;
--> statement-breakpoint
ALTER TABLE "keyword_hit_deliveries"
ADD CONSTRAINT "keyword_hit_deliveries_bot_fk"
FOREIGN KEY ("bot_id")
REFERENCES "telegram_bots"("id")
ON UPDATE CASCADE;
