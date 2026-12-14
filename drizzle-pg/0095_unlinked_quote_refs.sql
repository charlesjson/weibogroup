CREATE TABLE IF NOT EXISTS "unlinked_quote_refs" (
	"account_id" text NOT NULL,
	"group_id" text NOT NULL,
	"message_id" text NOT NULL,
	"depth" smallint NOT NULL,
	"message_time" integer,
	"quoted_prefix" text NOT NULL,
	"is_truncated" boolean DEFAULT false NOT NULL,
	CONSTRAINT "unlinked_quote_refs_pk" PRIMARY KEY("account_id","group_id","message_id","depth")
);
--> statement-breakpoint
DO $$ BEGIN
	IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'unlinked_quote_refs_message_fk') THEN
		ALTER TABLE "unlinked_quote_refs" ADD CONSTRAINT "unlinked_quote_refs_message_fk" FOREIGN KEY ("account_id","group_id","message_id") REFERENCES "messages"("account_id","group_id","message_id") ON DELETE cascade ON UPDATE cascade;
	END IF;
END $$;--> statement-breakpoint
-- Lock out writers while backfilling so the projection table and triggers become visible atomically.
LOCK TABLE "messages" IN SHARE ROW EXCLUSIVE MODE;
--> statement-breakpoint
WITH RECURSIVE quote_nodes AS (
	SELECT
		m."account_id",
		m."group_id",
		m."message_id",
		m."message_time",
		0::smallint AS "depth",
		m."quote" AS "node"
	FROM "messages" m
	WHERE m."is_deleted" = 0
		AND m."quote" IS NOT NULL
		AND jsonb_typeof(m."quote") = 'object'
	UNION ALL
	SELECT
		q."account_id",
		q."group_id",
		q."message_id",
		q."message_time",
		(q."depth" + 1)::smallint AS "depth",
		q."node" -> 'nested' AS "node"
	FROM quote_nodes q
	WHERE q."depth" < 10
		AND q."node" -> 'nested' IS NOT NULL
		AND jsonb_typeof(q."node" -> 'nested') = 'object'
)
INSERT INTO "unlinked_quote_refs" (
	"account_id",
	"group_id",
	"message_id",
	"depth",
	"message_time",
	"quoted_prefix",
	"is_truncated"
)
SELECT
	"account_id",
	"group_id",
	"message_id",
	"depth",
	"message_time",
	CASE
		WHEN right("node" ->> 'quotedContent', 1) = '…'
			THEN left(left("node" ->> 'quotedContent', GREATEST(char_length("node" ->> 'quotedContent') - 1, 0)), 6)
		ELSE left("node" ->> 'quotedContent', 256)
	END,
	right("node" ->> 'quotedContent', 1) = '…'
FROM quote_nodes
WHERE coalesce("node" ->> 'quotedContent', '') <> ''
	AND ("node" ->> 'quotedContent') <> '…'
	AND btrim("node" ->> 'quotedContent', E' \t\r\n') NOT IN ('图片', '文件', '视频', '链接', '微博', '表情', '动画表情')
	AND (
		coalesce("node" ->> 'messageId', '') = ''
		OR coalesce("node" ->> 'sender', '') = ''
	)
ON CONFLICT ("account_id", "group_id", "message_id", "depth") DO NOTHING;
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_unlinked_quote_refs_exact" ON "unlinked_quote_refs" USING btree ("account_id","group_id","quoted_prefix","message_time") WHERE NOT "is_truncated";--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "idx_unlinked_quote_refs_truncated" ON "unlinked_quote_refs" USING btree ("account_id","group_id","quoted_prefix","message_time") WHERE "is_truncated";--> statement-breakpoint
CREATE OR REPLACE FUNCTION "sync_unlinked_quote_refs"() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
	v_node jsonb;
	v_depth smallint := 0;
	v_qc text;
	v_is_trunc boolean;
	v_prefix text;
BEGIN
	IF TG_OP = 'UPDATE' AND OLD."quote" IS NOT NULL THEN
		DELETE FROM "unlinked_quote_refs"
		WHERE "account_id" = NEW."account_id"
			AND "group_id" = NEW."group_id"
			AND "message_id" = NEW."message_id";
	END IF;

	IF NEW."is_deleted" <> 0 OR NEW."quote" IS NULL OR jsonb_typeof(NEW."quote") <> 'object' THEN
		RETURN NEW;
	END IF;

	v_node := NEW."quote";
	WHILE v_node IS NOT NULL AND jsonb_typeof(v_node) = 'object' AND v_depth <= 10 LOOP
		v_qc := v_node ->> 'quotedContent';
		IF coalesce(v_qc, '') <> ''
			AND v_qc <> '…'
			AND btrim(v_qc, E' \t\r\n') NOT IN ('图片', '文件', '视频', '链接', '微博', '表情', '动画表情')
			AND (coalesce(v_node ->> 'messageId', '') = '' OR coalesce(v_node ->> 'sender', '') = '')
		THEN
			v_is_trunc := right(v_qc, 1) = '…';
			IF v_is_trunc THEN
				v_prefix := left(left(v_qc, GREATEST(char_length(v_qc) - 1, 0)), 6);
			ELSE
				v_prefix := left(v_qc, 256);
			END IF;
			INSERT INTO "unlinked_quote_refs" (
				"account_id",
				"group_id",
				"message_id",
				"depth",
				"message_time",
				"quoted_prefix",
				"is_truncated"
			) VALUES (
				NEW."account_id",
				NEW."group_id",
				NEW."message_id",
				v_depth,
				NEW."message_time",
				v_prefix,
				v_is_trunc
			)
			ON CONFLICT ("account_id", "group_id", "message_id", "depth") DO UPDATE
			SET "message_time" = EXCLUDED."message_time",
				"quoted_prefix" = EXCLUDED."quoted_prefix",
				"is_truncated" = EXCLUDED."is_truncated";
		END IF;
		v_node := v_node -> 'nested';
		v_depth := v_depth + 1;
	END LOOP;

	RETURN NEW;
END;
$$;
--> statement-breakpoint
DROP TRIGGER IF EXISTS "messages_unlinked_quote_refs_ins" ON "messages";--> statement-breakpoint
CREATE TRIGGER "messages_unlinked_quote_refs_ins"
AFTER INSERT ON "messages"
FOR EACH ROW
WHEN (NEW."is_deleted" = 0 AND NEW."quote" IS NOT NULL AND jsonb_typeof(NEW."quote") = 'object')
EXECUTE FUNCTION "sync_unlinked_quote_refs"();
--> statement-breakpoint
DROP TRIGGER IF EXISTS "messages_unlinked_quote_refs_upd" ON "messages";--> statement-breakpoint
CREATE TRIGGER "messages_unlinked_quote_refs_upd"
AFTER UPDATE OF "quote", "is_deleted", "message_time" ON "messages"
FOR EACH ROW
WHEN (
	(OLD."quote" IS NOT NULL OR NEW."quote" IS NOT NULL)
	AND (
		OLD."quote" IS DISTINCT FROM NEW."quote"
		OR OLD."is_deleted" IS DISTINCT FROM NEW."is_deleted"
		OR OLD."message_time" IS DISTINCT FROM NEW."message_time"
	)
)
EXECUTE FUNCTION "sync_unlinked_quote_refs"();
--> statement-breakpoint
-- Drop all 23 obsolete reverse-quote indexes on messages last to minimize ACCESS EXCLUSIVE lock time.
DROP INDEX IF EXISTS "idx_messages_unlinked_quote_content";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_0_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_1_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_2_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_3_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_4_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_5_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_6_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_7_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_8_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_9_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_10_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_0_truncated_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_1_truncated_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_2_truncated_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_3_truncated_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_4_truncated_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_5_truncated_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_6_truncated_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_7_truncated_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_8_truncated_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_9_truncated_search";--> statement-breakpoint
DROP INDEX IF EXISTS "idx_messages_quote_content_depth_10_truncated_search";
