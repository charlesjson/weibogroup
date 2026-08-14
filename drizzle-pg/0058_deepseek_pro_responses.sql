-- DeepSeek V4-Pro now natively supports the OpenAI Responses API.
--
-- Migration 0055 assigned the old Chat Completions transport to existing
-- DeepSeek V4-Pro profiles because Responses compatibility was not available
-- yet. Upgrade only those legacy Pro profiles; other explicit profile choices
-- and all other models remain unchanged.
UPDATE "llm_saved_profiles"
SET "protocol" = 'responses', "updated_at" = EXTRACT(EPOCH FROM now())::integer
WHERE "provider" = 'deepseek'
  AND "protocol" = 'chat-completions'
  AND lower(regexp_replace("model", '^opencode-go/', '', 1, 0, 'i')) ~ '^deepseek-v4-pro([._-]|$)';

UPDATE "llm_settings"
SET "profiles_json" = jsonb_set(
  "profiles_json",
  '{deepseek,protocol}',
  '"responses"'::jsonb,
  true
)
WHERE jsonb_typeof("profiles_json"->'deepseek') = 'object'
  AND lower(regexp_replace(COALESCE("profiles_json"->'deepseek'->>'model', ''), '^opencode-go/', '', 1, 0, 'i')) ~ '^deepseek-v4-pro([._-]|$)'
  AND COALESCE("profiles_json"->'deepseek'->>'protocol', 'chat-completions') = 'chat-completions';
