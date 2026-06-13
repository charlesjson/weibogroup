-- Enable pg_trgm extension for fuzzy text search (LIKE '%...%' acceleration).
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
-- Drop the old B-tree on content — it's useless for LIKE '%xxx%' queries.
-- Replace with a GIN index using pg_trgm for full substring search on content,
-- and a lean B-tree for sender lookups (prefix / exact match).
DROP INDEX IF EXISTS "idx_messages_search";
--> statement-breakpoint
CREATE INDEX "idx_messages_search" ON "messages" USING btree ("sender_name", "sender_uid");
--> statement-breakpoint
CREATE INDEX "idx_messages_content_trgm" ON "messages" USING gin ("content" gin_trgm_ops);
--> statement-breakpoint
-- Add ON DELETE CASCADE to keyword_hit_deliveries_bot_fk so deleting a bot
-- automatically removes its delivery records (consistent with the sibling FK).
ALTER TABLE "keyword_hit_deliveries" DROP CONSTRAINT IF EXISTS "keyword_hit_deliveries_bot_fk";
--> statement-breakpoint
ALTER TABLE "keyword_hit_deliveries"
ADD CONSTRAINT "keyword_hit_deliveries_bot_fk"
FOREIGN KEY ("bot_id") REFERENCES "telegram_bots"("id")
ON UPDATE CASCADE
ON DELETE CASCADE;
