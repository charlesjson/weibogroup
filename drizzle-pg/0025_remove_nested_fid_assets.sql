-- Only top-level message.fids are WebIM upload attachments accepted by the MSS
-- meta_query endpoint. Nested status.fid values identify linked Weibo posts /
-- media and were incorrectly stored as upload assets by the recursive scanner.
-- Preserve already-resolved nested assets: a small number of historical
-- status fids were accepted by MSS and may still provide a useful preview.
DELETE FROM "message_assets" AS asset
USING "messages" AS message
WHERE asset."account_id" = message."account_id"
  AND asset."group_id" = message."group_id"
  AND asset."message_id" = message."message_id"
  AND asset."asset_type" = 'fid'
  AND (
    coalesce(asset."url", '') = ''
    OR asset."raw_json" ? 'error'
  )
  AND NOT EXISTS (
    SELECT 1
    FROM jsonb_array_elements_text(
      CASE
        WHEN jsonb_typeof(message."raw_json"->'fids') = 'array'
          THEN message."raw_json"->'fids'
        ELSE '[]'::jsonb
      END
    ) AS top_level_fid(value)
    WHERE top_level_fid.value = asset."asset_key"
  );
