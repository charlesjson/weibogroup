ALTER TABLE "messages" ADD COLUMN IF NOT EXISTS "message_types" text[] NOT NULL DEFAULT ARRAY['text']::text[];
--> statement-breakpoint
WITH computed AS (
  SELECT
    m."account_id",
    m."group_id",
    m."message_id",
    CASE
      WHEN cardinality(calc.tags) = 0 AND coalesce(m."media_type", 0) = 0
        THEN ARRAY['text']::text[]
      ELSE calc.tags
    END AS next_types
  FROM "messages" AS m
  CROSS JOIN LATERAL (
    SELECT
      (
        jsonb_typeof(m."raw_json"->'red_envelope') = 'object'
        OR jsonb_typeof(m."raw_json"->'redpacket') = 'object'
        OR jsonb_typeof(m."raw_json"->'red_packet') = 'object'
        OR lower(coalesce(m."raw_json"->>'object_type', '')) IN ('red_envelope', 'redpacket', 'red_packet', 'hongbao')
        OR EXISTS (
          SELECT 1
          FROM jsonb_array_elements(
            CASE WHEN jsonb_typeof(m."raw_json"->'url_objects') = 'array' THEN m."raw_json"->'url_objects' ELSE '[]'::jsonb END
          ) AS item
          WHERE jsonb_typeof(item) = 'object'
            AND item <> '{}'::jsonb
            AND (
              lower(coalesce(item->>'object_type', '')) IN ('red_envelope', 'redpacket', 'red_packet', 'hongbao')
              OR lower(coalesce(item#>>'{object,object_type}', '')) IN ('red_envelope', 'redpacket', 'red_packet', 'hongbao')
              OR lower(coalesce(item#>>'{object,object,object_type}', '')) IN ('red_envelope', 'redpacket', 'red_packet', 'hongbao')
              OR lower(coalesce(item#>>'{object,object,object,object_type}', '')) IN ('red_envelope', 'redpacket', 'red_packet', 'hongbao')
              OR lower(coalesce(
                   item->>'page_pic',
                   item#>>'{object,page_pic}',
                   item#>>'{object,object,page_pic}',
                   item#>>'{info,page_pic}',
                   item->>'pic_url',
                   item#>>'{object,pic_url}',
                   item->>'image_url',
                   item#>>'{object,image_url}',
                   item->>'cover_url',
                   item#>>'{object,cover_url}',
                   ''
                 )) LIKE '%/red_envelope/%'
              OR lower(coalesce(
                   item->>'scheme',
                   item#>>'{object,scheme}',
                   item->>'url_ori',
                   item#>>'{info,url_long}',
                   item->>'target_url',
                   item#>>'{object,target_url}',
                   ''
                 )) LIKE 'sinaweibo://redpacket%'
              OR btrim(coalesce(
                   item->>'description',
                   item#>>'{info,description}',
                   item#>>'{object,description}',
                   item#>>'{object,summary}',
                   ''
                 )) LIKE '%的红包'
            )
        )
      ) AS has_red_payload,
      EXISTS (
        SELECT 1
        FROM jsonb_array_elements(
          CASE WHEN jsonb_typeof(m."raw_json"->'url_objects') = 'array' THEN m."raw_json"->'url_objects' ELSE '[]'::jsonb END
        ) AS item
        WHERE jsonb_typeof(item) = 'object' AND item <> '{}'::jsonb
      ) AS has_linked_obj,
      btrim(coalesce(m."content", '')) IN ('收到红包消息，请在手机上查看', '[红包]') AS is_red_content,
      (
        (m."raw_json" ? 'audio_url' AND m."raw_json"->'audio_url' <> 'null'::jsonb)
        OR (m."raw_json" ? 'voice_url' AND m."raw_json"->'voice_url' <> 'null'::jsonb)
        OR EXISTS (
          SELECT 1 FROM "message_assets" ma
          WHERE ma."account_id" = m."account_id"
            AND ma."group_id" = m."group_id"
            AND ma."message_id" = m."message_id"
            AND (ma."asset_type" = 'audio' OR (ma."asset_type" = 'fid' AND ma."title" = '__weibo_audio__'))
        )
      ) AS has_audio
  ) AS flags
  CROSS JOIN LATERAL (
    SELECT coalesce(array_agg(DISTINCT t) FILTER (WHERE t IS NOT NULL), ARRAY[]::text[]) AS tags
    FROM unnest(ARRAY[
      CASE WHEN m."media_type" = 1 THEN 'image' END,
      CASE WHEN m."media_type" = 4 OR flags.has_audio THEN 'audio' END,
      CASE WHEN m."media_type" = 5 THEN 'file' END,
      CASE WHEN m."media_type" IN (9, 15) THEN 'emoticon' END,
      CASE WHEN m."media_type" = 10 THEN 'video' END,
      CASE WHEN m."media_type" = 11 OR (m."media_type" = 13 AND flags.has_linked_obj AND NOT flags.has_red_payload AND NOT flags.is_red_content) THEN 'link' END,
      CASE WHEN (m."media_type" = 13 AND NOT (flags.has_linked_obj AND NOT flags.has_red_payload AND NOT flags.is_red_content)) OR flags.has_red_payload THEN 'red_envelope' END,
      CASE WHEN m."media_type" = 14 THEN 'weibo_status' END,
      CASE WHEN m."is_system" = 1 OR m."message_kind" = 'system_notice' THEN 'system' END,
      CASE WHEN m."message_type" = 344 OR m."is_recalled" = 1 THEN 'recall' END
    ]) AS u(t)
  ) AS calc
  WHERE m."message_types" = ARRAY['text']::text[]
    AND (
      coalesce(m."media_type", 0) <> 0
      OR m."is_system" = 1
      OR m."message_kind" = 'system_notice'
      OR m."message_type" = 344
      OR m."is_recalled" = 1
      OR m."raw_json" ?| ARRAY['red_envelope', 'redpacket', 'red_packet', 'object_type', 'audio_url', 'voice_url']
      OR EXISTS (
        SELECT 1 FROM "message_assets" ma
        WHERE ma."account_id" = m."account_id"
          AND ma."group_id" = m."group_id"
          AND ma."message_id" = m."message_id"
          AND (ma."asset_type" = 'audio' OR (ma."asset_type" = 'fid' AND ma."title" = '__weibo_audio__'))
      )
    )
)
UPDATE "messages" AS m
SET "message_types" = c.next_types
FROM computed AS c
WHERE m."account_id" = c."account_id"
  AND m."group_id" = c."group_id"
  AND m."message_id" = c."message_id"
  AND m."message_types" IS DISTINCT FROM c.next_types;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_messages_visible_non_text_types" ON "messages" USING gin ("message_types") WHERE "messages"."is_deleted" = 0 AND "messages"."message_types" <> ARRAY['text']::text[];
