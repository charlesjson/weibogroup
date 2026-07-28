-- Sender-name searches use leading-wildcard LIKE/pg_trgm semantics, while
-- exact sender UID filters use idx_messages_sender(account_id, sender_uid).
-- The old (sender_name, sender_uid) B-tree therefore added write/reindex cost
-- without serving the actual query shapes.
DROP INDEX IF EXISTS "idx_messages_search";
