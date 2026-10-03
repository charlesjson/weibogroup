CREATE INDEX "idx_messages_visible_order" ON "messages" USING btree ("account_id","group_id",coalesce("message_time", 0) DESC,(CASE
    WHEN "message_id"::text <> '' AND translate("message_id"::text, '0123456789', '') = ''
    THEN '0:' || lpad(length(coalesce(nullif(ltrim("message_id"::text, '0'), ''), '0'))::text, 10, '0') || ':' || coalesce(nullif(ltrim("message_id"::text, '0'), ''), '0')
    ELSE '1:' || "message_id"::text
  END) DESC,"message_id" DESC) WHERE "messages"."is_deleted" = 0;--> statement-breakpoint
CREATE INDEX "idx_messages_visible_time" ON "messages" USING btree ("account_id","group_id","message_time") WHERE "messages"."is_deleted" = 0;