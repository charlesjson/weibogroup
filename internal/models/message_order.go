package models

// MessageIDOrder is the archive ordering expression for the messages table aliased as m.
// It preserves arbitrary decimal precision and the legacy nonnumeric ordering.
const MessageIDOrder = `(CASE WHEN m.message_id<>'' AND translate(m.message_id,'0123456789','')='' THEN '0:'||lpad(length(coalesce(nullif(ltrim(m.message_id,'0'),''),'0'))::text,10,'0')||':'||coalesce(nullif(ltrim(m.message_id,'0'),''),'0') ELSE '1:'||m.message_id END)`
