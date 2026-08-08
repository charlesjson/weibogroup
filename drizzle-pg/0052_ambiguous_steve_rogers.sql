CREATE TABLE "user_message_stats" (
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"sender_uid" text NOT NULL,
	"message_count" integer DEFAULT 0 NOT NULL,
	"last_message_time" integer,
	"updated_at" integer NOT NULL,
	CONSTRAINT "user_message_stats_account_id_group_id_sender_uid_pk" PRIMARY KEY("account_id","group_id","sender_uid")
);
--> statement-breakpoint
ALTER TABLE "user_message_stats" ADD CONSTRAINT "user_message_stats_group_fk" FOREIGN KEY ("account_id","group_id") REFERENCES "groups"("account_id","group_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
CREATE INDEX "idx_user_message_stats_rank" ON "user_message_stats" USING btree ("account_id","group_id","message_count" DESC,"sender_uid");
--> statement-breakpoint
INSERT INTO "user_message_stats" (
  "account_id", "group_id", "sender_uid", "message_count", "last_message_time", "updated_at"
)
SELECT
  "account_id", "group_id", "sender_uid", count(*)::integer, max("message_time"),
  EXTRACT(EPOCH FROM now())::integer
FROM "messages"
WHERE "is_deleted" = 0
  AND "is_system" = 0
  AND NULLIF("sender_uid", '') IS NOT NULL
GROUP BY "account_id", "group_id", "sender_uid";
--> statement-breakpoint
CREATE OR REPLACE FUNCTION "update_user_message_stats"()
RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
  old_active boolean := false;
  new_active boolean := false;
BEGIN
  IF TG_OP <> 'INSERT' THEN
    old_active := NULLIF(OLD."sender_uid", '') IS NOT NULL
      AND OLD."is_deleted" = 0
      AND OLD."is_system" = 0;
  END IF;
  IF TG_OP <> 'DELETE' THEN
    new_active := NULLIF(NEW."sender_uid", '') IS NOT NULL
      AND NEW."is_deleted" = 0
      AND NEW."is_system" = 0;
  END IF;

  -- A re-crawl normally updates only content/profile metadata. If the active
  -- sender key is unchanged, keep its count and repair the timestamp only
  -- when the message time itself changed.
  IF TG_OP = 'UPDATE'
    AND old_active
    AND new_active
    AND OLD."account_id" = NEW."account_id"
    AND OLD."group_id" = NEW."group_id"
    AND OLD."sender_uid" = NEW."sender_uid"
  THEN
    IF OLD."message_time" IS DISTINCT FROM NEW."message_time" THEN
      UPDATE "user_message_stats"
      SET "last_message_time" = (
        SELECT max("message_time")
        FROM "messages"
        WHERE "account_id" = NEW."account_id"
          AND "group_id" = NEW."group_id"
          AND "sender_uid" = NEW."sender_uid"
          AND "is_deleted" = 0
          AND "is_system" = 0
      ),
      "updated_at" = EXTRACT(EPOCH FROM now())::integer
      WHERE "account_id" = NEW."account_id"
        AND "group_id" = NEW."group_id"
        AND "sender_uid" = NEW."sender_uid";
    END IF;
    RETURN NEW;
  END IF;

  IF old_active THEN
    UPDATE "user_message_stats"
    SET "message_count" = GREATEST("message_count" - 1, 0),
        "last_message_time" = CASE
          WHEN "message_count" <= 1 THEN NULL
          WHEN "last_message_time" IS NOT DISTINCT FROM OLD."message_time" THEN (
            SELECT max("message_time")
            FROM "messages"
            WHERE "account_id" = OLD."account_id"
              AND "group_id" = OLD."group_id"
              AND "sender_uid" = OLD."sender_uid"
              AND "is_deleted" = 0
              AND "is_system" = 0
          )
          ELSE "last_message_time"
        END,
        "updated_at" = EXTRACT(EPOCH FROM now())::integer
    WHERE "account_id" = OLD."account_id"
      AND "group_id" = OLD."group_id"
      AND "sender_uid" = OLD."sender_uid";

    DELETE FROM "user_message_stats"
    WHERE "account_id" = OLD."account_id"
      AND "group_id" = OLD."group_id"
      AND "sender_uid" = OLD."sender_uid"
      AND "message_count" <= 0;
  END IF;

  IF new_active THEN
    INSERT INTO "user_message_stats" (
      "account_id", "group_id", "sender_uid", "message_count", "last_message_time", "updated_at"
    ) VALUES (
      NEW."account_id", NEW."group_id", NEW."sender_uid", 1, NEW."message_time",
      EXTRACT(EPOCH FROM now())::integer
    )
    ON CONFLICT ("account_id", "group_id", "sender_uid") DO UPDATE
    SET "message_count" = "user_message_stats"."message_count" + 1,
        "last_message_time" = CASE
          WHEN EXCLUDED."last_message_time" IS NULL THEN "user_message_stats"."last_message_time"
          WHEN "user_message_stats"."last_message_time" IS NULL THEN EXCLUDED."last_message_time"
          ELSE GREATEST("user_message_stats"."last_message_time", EXCLUDED."last_message_time")
        END,
        "updated_at" = EXTRACT(EPOCH FROM now())::integer;
  END IF;

  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_user_message_stats"
AFTER INSERT OR UPDATE OR DELETE ON "messages"
FOR EACH ROW EXECUTE FUNCTION "update_user_message_stats"();
