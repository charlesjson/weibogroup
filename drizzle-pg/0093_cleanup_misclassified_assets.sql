DELETE FROM "message_assets" a
USING "messages" m
WHERE a."account_id" = m."account_id"
  AND a."group_id" = m."group_id"
  AND a."message_id" = m."message_id"
  AND (
    (
      a."asset_type" = 'red_envelope'
      AND a."asset_key" = m."message_id" || ':red-envelope'
      AND COALESCE(m."media_type", 0) <> 13
      AND jsonb_typeof(m."raw_json"->'red_envelope') IS DISTINCT FROM 'object'
      AND jsonb_typeof(m."raw_json"->'redpacket') IS DISTINCT FROM 'object'
      AND jsonb_typeof(m."raw_json"->'red_packet') IS DISTINCT FROM 'object'
    )
    OR (
      a."asset_type" = 'location'
      AND a."asset_key" = m."message_id" || ':location'
      AND m."media_type" = 5
      AND m."raw_json"->'location' IS NULL
      AND m."raw_json"->'location_info' IS NULL
      AND m."raw_json"->'poi' IS NULL
    )
  );
