-- idx_messages_content_trgm predates the Drizzle schema snapshot (migration
-- 0009). IF NOT EXISTS brings schema metadata back in sync without rebuilding
-- the deployed 155 MB index.
CREATE INDEX IF NOT EXISTS "idx_messages_content_trgm" ON "messages" USING gin ("content" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_messages_sender_name_trgm" ON "messages" USING gin ("sender_name" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_messages_sender_uid_trgm" ON "messages" USING gin ("sender_uid" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_users_screen_name_trgm" ON "users" USING gin ("screen_name" gin_trgm_ops);
