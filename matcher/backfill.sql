WITH candidates AS MATERIALIZED (
  SELECT account_id, group_id, message_id, alert_eligible, is_deleted
  FROM messages
  WHERE ($1::text IS NULL OR (account_id, group_id, message_id) > ($1, $2, $3))
  ORDER BY account_id, group_id, message_id
  LIMIT $4
), missing AS MATERIALIZED (
  SELECT c.account_id, c.group_id, c.message_id FROM candidates c
  LEFT JOIN LATERAL (
    SELECT id FROM alert_events ae
    WHERE ae.account_id = c.account_id AND ae.group_id = c.group_id AND ae.message_id = c.message_id
    LIMIT 1
  ) ae ON true
  WHERE c.alert_eligible = 1 AND c.is_deleted = 0 AND ae.id IS NULL
), inserted AS (
  INSERT INTO alert_events (account_id, group_id, message_id, source, payload_json, status, created_at)
  SELECT m.account_id, m.group_id, m.message_id, m.source,
    json_build_object(
      'content', m.content, 'senderUid', m.sender_uid,
      'senderName', coalesce(m.sender_name, u.screen_name),
      'messageTime', m.message_time, 'groupName', g.name
    )::text, 'pending', m.inserted_at
  FROM missing c
  JOIN LATERAL (
    SELECT * FROM messages m WHERE m.account_id = c.account_id
      AND m.group_id = c.group_id AND m.message_id = c.message_id LIMIT 1
  ) m ON true
  LEFT JOIN groups g ON g.account_id = m.account_id AND g.group_id = m.group_id
  LEFT JOIN users u ON u.account_id = m.account_id AND u.uid = m.sender_uid
  ON CONFLICT DO NOTHING
  RETURNING 1
)
SELECT (SELECT count(*)::int FROM inserted) AS inserted_count,
  (SELECT count(*)::int FROM candidates) AS scanned_count,
  (SELECT json_build_array(account_id, group_id, message_id) FROM candidates
    ORDER BY account_id DESC, group_id DESC, message_id DESC LIMIT 1) AS cursor
