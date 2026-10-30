-- Production can prebuild this index CONCURRENTLY before the transactional migrator runs.
CREATE INDEX IF NOT EXISTS "idx_messages_visible_mid_order" ON "messages" USING btree ("account_id","group_id",(CASE
    WHEN "message_id"::text <> '' AND translate("message_id"::text, '0123456789', '') = ''
    THEN '0:' || lpad(length(coalesce(nullif(ltrim("message_id"::text, '0'), ''), '0'))::text, 10, '0') || ':' || coalesce(nullif(ltrim("message_id"::text, '0'), ''), '0')
    ELSE '1:' || "message_id"::text
  END) DESC,"message_id" DESC) WHERE "messages"."is_deleted" = 0;
