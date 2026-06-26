-- Repair databases where migration 0009 was recorded after a stale build had
-- already kept idx_messages_search as a B-tree over the unbounded content text.
-- That legacy index rejects long messages with "index row size exceeds" errors.
CREATE EXTENSION IF NOT EXISTS pg_trgm;
--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_search";
--> statement-breakpoint
CREATE INDEX "idx_messages_search" ON "messages" USING btree ("sender_name", "sender_uid");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_messages_content_trgm" ON "messages" USING gin ("content" gin_trgm_ops);
