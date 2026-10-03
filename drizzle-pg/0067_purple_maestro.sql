CREATE TABLE "group_message_counts" (
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"message_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "group_message_counts_account_id_group_id_pk" PRIMARY KEY("account_id","group_id")
);
--> statement-breakpoint
ALTER TABLE "group_message_counts" ADD CONSTRAINT "group_message_counts_group_fk" FOREIGN KEY ("account_id","group_id") REFERENCES "groups"("account_id","group_id") ON DELETE cascade ON UPDATE cascade;--> statement-breakpoint
-- Lock out writers while backfilling; counts and the trigger become visible together.
LOCK TABLE "messages" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
INSERT INTO "group_message_counts" ("account_id", "group_id", "message_count")
SELECT "account_id", "group_id", count(*)::integer FROM "messages"
WHERE "is_deleted" = 0 GROUP BY "account_id", "group_id";
--> statement-breakpoint
CREATE FUNCTION "update_group_message_counts"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE old_visible boolean := false; new_visible boolean := false;
BEGIN
  IF TG_OP <> 'INSERT' THEN old_visible := OLD.is_deleted = 0; END IF;
  IF TG_OP <> 'DELETE' THEN new_visible := NEW.is_deleted = 0; END IF;
  IF TG_OP = 'UPDATE' AND old_visible = new_visible
    AND OLD.account_id = NEW.account_id AND OLD.group_id = NEW.group_id THEN RETURN NEW; END IF;
  -- A group/account key rename cascades the summary row itself. The message
  -- trigger must not add the same visible messages again under the new key.
  IF TG_OP = 'UPDATE' AND old_visible = new_visible
    AND (OLD.account_id <> NEW.account_id OR OLD.group_id <> NEW.group_id)
    AND NOT EXISTS (SELECT 1 FROM groups WHERE account_id = OLD.account_id AND group_id = OLD.group_id)
  THEN RETURN NEW; END IF;
  IF old_visible THEN
    UPDATE group_message_counts SET message_count = message_count - 1
    WHERE account_id = OLD.account_id AND group_id = OLD.group_id;
  END IF;
  IF new_visible THEN
    INSERT INTO group_message_counts (account_id, group_id, message_count)
    VALUES (NEW.account_id, NEW.group_id, 1)
    ON CONFLICT (account_id, group_id) DO UPDATE
    SET message_count = group_message_counts.message_count + 1;
  END IF;
  IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
  RETURN NEW;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "messages_group_message_counts"
AFTER INSERT OR DELETE OR UPDATE OF account_id, group_id, is_deleted ON "messages"
FOR EACH ROW EXECUTE FUNCTION "update_group_message_counts"();
