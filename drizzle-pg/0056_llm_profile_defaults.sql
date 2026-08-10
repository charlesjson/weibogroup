-- Upgrade persisted LLM settings to the complete provider catalog.
--
-- Provider profiles are stored as one JSON object so an existing deployment
-- can predate a provider being added to the catalog.  The runtime deliberately
-- rejects that incomplete shape; this migration repairs it once while
-- preserving every value already chosen by the operator.  These defaults are
-- historical migration data, not a second runtime catalog.
UPDATE "llm_settings"
SET "profiles_json" = COALESCE("profiles_json", '{}'::jsonb)
  || jsonb_build_object(
    'openai',
      jsonb_build_object(
        'baseUrl', 'https://api.openai.com/v1',
        'model', 'gpt-4o-mini',
        'protocol', 'responses'
      )
      || CASE WHEN jsonb_typeof("profiles_json"->'openai') = 'object'
              THEN "profiles_json"->'openai' ELSE '{}'::jsonb END,
    'deepseek',
      jsonb_build_object(
        'baseUrl', 'https://api.deepseek.com',
        'model', 'deepseek-v4-flash',
        'protocol', 'responses'
      )
      || CASE WHEN jsonb_typeof("profiles_json"->'deepseek') = 'object'
              THEN "profiles_json"->'deepseek' ELSE '{}'::jsonb END,
    'volcengine',
      jsonb_build_object(
        'baseUrl', 'https://ark.cn-beijing.volces.com/api/coding/v3',
        'model', 'ark-code-latest',
        'protocol', 'chat-completions'
      )
      || CASE WHEN jsonb_typeof("profiles_json"->'volcengine') = 'object'
              THEN "profiles_json"->'volcengine' ELSE '{}'::jsonb END,
    'opencodego',
      jsonb_build_object(
        'baseUrl', 'https://opencode.ai/zen/go/v1',
        'model', 'deepseek-v4-flash',
        'protocol', 'chat-completions'
      )
      || CASE WHEN jsonb_typeof("profiles_json"->'opencodego') = 'object'
              THEN "profiles_json"->'opencodego' ELSE '{}'::jsonb END,
    'custom',
      jsonb_build_object(
        'baseUrl', 'https://api.openai.com/v1',
        'model', 'gpt-4o-mini',
        'protocol', 'chat-completions'
      )
      || CASE WHEN jsonb_typeof("profiles_json"->'custom') = 'object'
              THEN "profiles_json"->'custom' ELSE '{}'::jsonb END
  )
WHERE "id" = 1;
