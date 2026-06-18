ALTER TABLE "messages"
ADD COLUMN "is_recalled" integer NOT NULL DEFAULT 0;
--> statement-breakpoint
UPDATE "messages"
SET "is_recalled" = 1
WHERE "sub_type" = 101
  AND coalesce("recall_status", 0) = 0
  AND (
    coalesce("content", '') LIKE '%撤回了一条消息%'
    OR coalesce(("raw_json"::jsonb ->> 'template'), '') LIKE '%撤回了一条消息%'
    OR coalesce(("raw_json"::jsonb ->> 'content'), '') LIKE '%撤回了一条消息%'
  );
