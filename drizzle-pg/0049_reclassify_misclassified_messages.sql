-- Reclassify messages that were incorrectly marked as system notices.
-- The corrected classification logic now checks for a real from_user:
-- a type-322 message with a real sender (not the fans-group bot) is a
-- user message, regardless of template content. This migration applies
-- the same criteria to existing DB data.
UPDATE messages
SET is_system = 0, message_kind = 'user_message', updated_at = EXTRACT(EPOCH FROM now())::integer
WHERE is_system = 1
  AND message_kind = 'system_notice'
  -- The message has a real sender (from_user with a non-empty, non-bot uid)
  AND COALESCE(raw_json->'from_user'->>'id', raw_json->>'from_uid', '') NOT IN ('', '5394206608')
  AND COALESCE(raw_json->'from_user'->>'screen_name', '') != '粉丝群'
  AND COALESCE(raw_json->'from_user'->>'profile_url', '') != 'fansgroups'
  -- Keep genuine recall placeholders (type 344 with recall language)
  AND NOT (
    message_type = 344
    AND COALESCE(content, '') ~ '撤回[\s\S]{0,20}消息'
  );
