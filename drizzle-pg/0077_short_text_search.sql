-- Two-character literals cannot use an internal pg_trgm trigram. Index exact
-- adjacent Unicode character pairs; query code still rechecks literal LIKE.
CREATE OR REPLACE FUNCTION weibogroup_text_bigrams(value text)
RETURNS text[]
LANGUAGE sql IMMUTABLE STRICT PARALLEL SAFE AS $$
  SELECT coalesce(array_agg(DISTINCT character || next_character)
    FILTER (WHERE next_character IS NOT NULL), ARRAY[]::text[])
  FROM (
    SELECT character, lead(character) OVER (ORDER BY position) AS next_character
    FROM unnest(string_to_array(value, NULL)) WITH ORDINALITY AS chars(character, position)
  ) AS pairs
$$;
--> statement-breakpoint
-- Production installs prebuild this index CONCURRENTLY before activating the
-- migration. IF NOT EXISTS then makes startup metadata registration immediate.
CREATE INDEX IF NOT EXISTS idx_messages_content_bigrams
  ON messages USING gin (weibogroup_text_bigrams(content))
  WHERE is_deleted = 0 AND content IS NOT NULL;
