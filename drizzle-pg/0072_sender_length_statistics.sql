-- Length expressions need statistics so sparse fallback branches use their partial indexes.
CREATE STATISTICS IF NOT EXISTS "messages_sender_lengths" ON (char_length("sender_name")), (char_length("sender_uid")) FROM "messages";
--> statement-breakpoint
ANALYZE "messages";
