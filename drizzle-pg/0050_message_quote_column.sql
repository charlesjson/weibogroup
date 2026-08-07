-- Add a jsonb column to store the parsed quote/reply structure.
-- Populated at ingestion time by the normalizer; old rows remain NULL and
-- are parsed on-the-fly by the API serialization layer as a fallback.
ALTER TABLE messages ADD COLUMN IF NOT EXISTS quote jsonb;
