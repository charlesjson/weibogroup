-- PHASE 3 CLEANUP MIGRATION
-- IRREVERSIBLE: this migration drops legacy notification tables and deprecated
-- telegram_bots columns after the Phase 2/3 codepaths no longer read them.

DROP TABLE IF EXISTS "keyword_hit_deliveries";
DROP TABLE IF EXISTS "keyword_hits";
DROP TABLE IF EXISTS "keyword_alerts";
DROP TABLE IF EXISTS "telegram_jobs";
DROP TABLE IF EXISTS "telegram_routes";

ALTER TABLE "telegram_bots"
  DROP COLUMN IF EXISTS "chat_id",
  DROP COLUMN IF EXISTS "target_chats",
  DROP COLUMN IF EXISTS "keywords",
  DROP COLUMN IF EXISTS "message_template",
  DROP COLUMN IF EXISTS "filter_accounts",
  DROP COLUMN IF EXISTS "filter_groups",
  DROP COLUMN IF EXISTS "admin_chat_ids";
