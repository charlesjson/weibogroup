-- DeepSeek V4-Pro now natively supports the OpenAI Responses API.
--
-- Migration 0055 assigned the old Chat Completions transport to the default
-- DeepSeek V4-Pro provider profile because Responses compatibility was not
-- available yet. Upgrade that unnamed provider profile only. Named saved
-- profiles are explicit operator choices and must remain untouched.

UPDATE "llm_settings"
SET "profiles_json" = jsonb_set(
  "profiles_json",
  '{deepseek,protocol}',
  '"responses"'::jsonb,
  true
)
WHERE jsonb_typeof("profiles_json"->'deepseek') = 'object'
  AND lower(regexp_replace(trim(COALESCE("profiles_json"->'deepseek'->>'model', '')), '^opencode-go/', '', 1, 0, 'i')) ~ '^deepseek-v4-pro([._-]|$)'
  AND COALESCE("profiles_json"->'deepseek'->>'protocol', 'chat-completions') = 'chat-completions';
