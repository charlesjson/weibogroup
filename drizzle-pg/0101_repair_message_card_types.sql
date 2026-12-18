-- 0099 could leave media_type 13 without a tag when a JSON key was
-- missing. It also skipped red envelopes identified only by url_objects.
-- Match internal/msgtype.Classify without reclassifying unrelated media.
WITH cards AS (
  SELECT m.account_id, m.group_id, m.message_id, m.media_type,
         CASE WHEN jsonb_typeof(m.raw_json->'url_objects') = 'array'
              THEN m.raw_json->'url_objects' ELSE '[]'::jsonb END AS items,
         coalesce(nullif(btrim(m.content), ''),
                  nullif(btrim(m.raw_json->>'content'), ''),
                  btrim(m.raw_json->>'text'), '') AS body,
         coalesce(jsonb_typeof(m.raw_json->'red_envelope') = 'object'
               OR jsonb_typeof(m.raw_json->'redpacket') = 'object'
               OR jsonb_typeof(m.raw_json->'red_packet') = 'object'
               OR lower(btrim(m.raw_json->>'object_type')) IN
                  ('red_envelope', 'redpacket', 'red_packet', 'hongbao'), false) AS red
  FROM messages AS m
  WHERE NOT (m.message_types @> ARRAY['red_envelope']::text[])
    AND (m.media_type = 13 OR m.raw_json->'url_objects'->0 IS NOT NULL)
), classified AS MATERIALIZED (
  SELECT c.account_id, c.group_id, c.message_id, c.media_type,
         CASE
           WHEN c.red OR flags.red THEN 'red_envelope'
           WHEN c.media_type = 13 AND flags.linked
                AND c.body NOT IN ('收到红包消息，请在手机上查看', '[红包]') THEN 'link'
           WHEN c.media_type = 13 THEN 'red_envelope'
         END AS tag
  FROM cards AS c
  CROSS JOIN LATERAL (
    SELECT count(*) > 0 AS linked,
           bool_or(
             -- Only follow the object chain, never an embedded status.
             EXISTS (
               SELECT 1 FROM (VALUES (item), (item->'object'),
                  (item#>'{object,object}'), (item#>'{object,object,object}')) AS chain(node)
               WHERE lower(btrim(node->>'object_type')) IN
                     ('red_envelope', 'redpacket', 'red_packet', 'hongbao')
             )
             OR EXISTS (
               SELECT 1 FROM (VALUES (item), (item->'info'),
                  (item->'object'), (item#>'{object,object}')) AS hints(node)
               CROSS JOIN LATERAL jsonb_each(
                 CASE WHEN jsonb_typeof(node) = 'object' THEN node ELSE '{}'::jsonb END
               ) AS field(k, val)
               WHERE jsonb_typeof(val) = 'string' AND (
                 (k IN ('page_pic', 'pic_url', 'image_url', 'cover_url')
                  AND strpos(lower(val #>> '{}'), '/red_envelope/') > 0)
                 OR (k IN ('scheme', 'url_ori', 'url_long', 'target_url')
                     AND starts_with(lower(btrim(val #>> '{}')), 'sinaweibo://redpacket'))
                 OR (k IN ('description', 'summary') AND btrim(val #>> '{}') LIKE '%的红包')
               )
             )
           ) AS red
    FROM jsonb_array_elements(c.items) AS objects(item)
    WHERE jsonb_typeof(item) = 'object' AND item <> '{}'::jsonb
  ) AS flags
)
UPDATE messages AS m
SET message_types = array_prepend(c.tag, array_remove(
      CASE WHEN c.media_type = 13 THEN array_remove(m.message_types, 'link')
           ELSE m.message_types END, 'text'))
FROM classified AS c
WHERE (m.account_id, m.group_id, m.message_id) = (c.account_id, c.group_id, c.message_id)
  AND c.tag IS NOT NULL
  AND NOT (m.message_types @> ARRAY[c.tag]);
