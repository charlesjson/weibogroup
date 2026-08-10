ALTER TABLE "llm_saved_profiles" ADD COLUMN "protocol" text;--> statement-breakpoint
UPDATE "llm_saved_profiles"
SET "protocol" = CASE
  WHEN "provider" = 'openai' THEN 'responses'
  WHEN "provider" = 'deepseek'
    AND lower(regexp_replace("model", '^opencode-go/', '', 1, 0, 'i')) LIKE 'deepseek-v4-flash%'
    THEN 'responses'
  WHEN "provider" = 'opencodego'
    AND lower(regexp_replace("model", '^opencode-go/', '', 1, 0, 'i')) = 'gpt-5.6-luna'
    THEN 'responses'
  WHEN "provider" = 'opencodego'
    AND (
      lower(regexp_replace("model", '^opencode-go/', '', 1, 0, 'i')) LIKE 'qwen%'
      OR lower(regexp_replace("model", '^opencode-go/', '', 1, 0, 'i')) LIKE 'minimax-%'
    )
    THEN 'anthropic-messages'
  ELSE 'chat-completions'
END;--> statement-breakpoint
ALTER TABLE "llm_saved_profiles" ALTER COLUMN "protocol" SET NOT NULL;--> statement-breakpoint
ALTER TABLE "llm_saved_profiles" ADD CONSTRAINT "llm_saved_profiles_protocol_check" CHECK ("llm_saved_profiles"."protocol" in ('chat-completions', 'responses', 'anthropic-messages'));--> statement-breakpoint
UPDATE "llm_settings"
SET "profiles_json" = jsonb_set(
  jsonb_set(
    jsonb_set(
      jsonb_set(
        jsonb_set("profiles_json", '{openai,protocol}', '"responses"'::jsonb, true),
        '{deepseek,protocol}',
        CASE
          WHEN lower(regexp_replace(COALESCE("profiles_json"->'deepseek'->>'model', ''), '^opencode-go/', '', 1, 0, 'i')) LIKE 'deepseek-v4-flash%'
            THEN '"responses"'::jsonb
          ELSE '"chat-completions"'::jsonb
        END,
        true
      ),
      '{volcengine,protocol}', '"chat-completions"'::jsonb, true
    ),
    '{opencodego,protocol}',
    CASE
      WHEN lower(regexp_replace(COALESCE("profiles_json"->'opencodego'->>'model', ''), '^opencode-go/', '', 1, 0, 'i')) = 'gpt-5.6-luna'
        THEN '"responses"'::jsonb
      WHEN lower(regexp_replace(COALESCE("profiles_json"->'opencodego'->>'model', ''), '^opencode-go/', '', 1, 0, 'i')) LIKE 'qwen%'
        OR lower(regexp_replace(COALESCE("profiles_json"->'opencodego'->>'model', ''), '^opencode-go/', '', 1, 0, 'i')) LIKE 'minimax-%'
        THEN '"anthropic-messages"'::jsonb
      ELSE '"chat-completions"'::jsonb
    END,
    true
  ),
  '{custom,protocol}', '"chat-completions"'::jsonb, true
)
WHERE "profiles_json" IS NOT NULL;
