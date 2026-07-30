-- Registered-user integrity hardening.
--
-- This migration turns the tenant ownership columns added in 0032 into
-- enforceable graph-wide invariants, introduces the security audit log, and
-- repairs historical rows before validating the new foreign keys.

CREATE TABLE "security_audit_events" (
  "id" bigserial PRIMARY KEY NOT NULL,
  "actor_user_id" text,
  "target_user_id" text,
  "action" text NOT NULL,
  "outcome" text NOT NULL DEFAULT 'success',
  "ip_address" text,
  "user_agent" text,
  "detail_json" jsonb NOT NULL DEFAULT '{}'::jsonb,
  "created_at" integer NOT NULL,
  CONSTRAINT "security_audit_outcome_check" CHECK ("outcome" IN ('success', 'failure')),
  CONSTRAINT "security_audit_actor_user_fk"
    FOREIGN KEY ("actor_user_id") REFERENCES "app_users"("id") ON DELETE SET NULL,
  CONSTRAINT "security_audit_target_user_fk"
    FOREIGN KEY ("target_user_id") REFERENCES "app_users"("id") ON DELETE SET NULL
);
--> statement-breakpoint
CREATE INDEX "idx_security_audit_created"
  ON "security_audit_events" ("created_at", "id");
--> statement-breakpoint
CREATE INDEX "idx_security_audit_actor_created"
  ON "security_audit_events" ("actor_user_id", "created_at");
--> statement-breakpoint
CREATE INDEX "idx_security_audit_target_created"
  ON "security_audit_events" ("target_user_id", "created_at");
--> statement-breakpoint
CREATE INDEX "idx_security_audit_action_created"
  ON "security_audit_events" ("action", "created_at");

--> statement-breakpoint
CREATE TABLE "notification_channels" (
  "platform" text NOT NULL,
  "channel_config_id" integer NOT NULL,
  "owner_user_id" text NOT NULL,
  "enabled" integer NOT NULL DEFAULT 1,
  "deleted_at" integer,
  "created_at" integer NOT NULL,
  "updated_at" integer NOT NULL,
  CONSTRAINT "notification_channels_platform_channel_config_id_pk"
    PRIMARY KEY ("platform", "channel_config_id"),
  CONSTRAINT "uq_notification_channels_scope"
    UNIQUE ("platform", "channel_config_id", "owner_user_id"),
  CONSTRAINT "notification_channels_platform_check"
    CHECK ("platform" IN ('telegram', 'discord')),
  CONSTRAINT "notification_channels_enabled_check"
    CHECK ("enabled" IN (0, 1)),
  CONSTRAINT "notification_channels_owner_user_fk"
    FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id")
);
--> statement-breakpoint
CREATE INDEX "idx_notification_channels_owner"
  ON "notification_channels" ("owner_user_id", "deleted_at", "platform", "channel_config_id");

-- The secret/detail tables are authoritative for live channels.
--> statement-breakpoint
INSERT INTO "notification_channels" (
  "platform", "channel_config_id", "owner_user_id", "enabled", "created_at", "updated_at"
)
SELECT 'telegram', "id", "owner_user_id", "enabled", "created_at", "updated_at"
FROM "telegram_bots"
ON CONFLICT ("platform", "channel_config_id") DO NOTHING;
--> statement-breakpoint
INSERT INTO "notification_channels" (
  "platform", "channel_config_id", "owner_user_id", "enabled", "created_at", "updated_at"
)
SELECT 'discord', "id", "owner_user_id", "enabled", "created_at", "updated_at"
FROM "discord_configs"
ON CONFLICT ("platform", "channel_config_id") DO NOTHING;

-- Historical databases can contain notification rows whose secret/detail row
-- was manually removed. Preserve their attribution through a disabled tombstone
-- parent instead of deleting sent/dead job history.
--> statement-breakpoint
WITH candidates AS (
  SELECT "platform", "channel_config_id", min("owner_user_id") AS "owner_user_id",
         min("created_at") AS "created_at", max("updated_at") AS "updated_at"
  FROM (
    SELECT "platform", "channel_config_id", "owner_user_id", "created_at", "updated_at" FROM "push_targets"
    UNION ALL
    SELECT "platform", "channel_config_id", "owner_user_id", "created_at", "updated_at" FROM "whitelist_grants"
    UNION ALL
    SELECT "platform", "channel_config_id", "owner_user_id", "created_at", "updated_at" FROM "monitor_rules"
    UNION ALL
    SELECT "platform", "channel_config_id", "owner_user_id", "created_at", "updated_at" FROM "push_jobs"
  ) refs
  WHERE "platform" IN ('telegram', 'discord')
  GROUP BY "platform", "channel_config_id"
)
INSERT INTO "notification_channels" (
  "platform", "channel_config_id", "owner_user_id", "enabled", "deleted_at", "created_at", "updated_at"
)
SELECT "platform", "channel_config_id", "owner_user_id", 0,
       extract(epoch from now())::int,
       coalesce("created_at", extract(epoch from now())::int),
       coalesce("updated_at", extract(epoch from now())::int)
FROM candidates
ON CONFLICT ("platform", "channel_config_id") DO NOTHING;

-- Normalize ownership to the channel parent. This repairs old partial tenant
-- migrations before the composite foreign keys are installed.
--> statement-breakpoint
UPDATE "push_targets" child
SET "owner_user_id" = parent."owner_user_id"
FROM "notification_channels" parent
WHERE child."platform" = parent."platform"
  AND child."channel_config_id" = parent."channel_config_id"
  AND child."owner_user_id" <> parent."owner_user_id";
--> statement-breakpoint
UPDATE "whitelist_grants" child
SET "owner_user_id" = parent."owner_user_id"
FROM "notification_channels" parent
WHERE child."platform" = parent."platform"
  AND child."channel_config_id" = parent."channel_config_id"
  AND child."owner_user_id" <> parent."owner_user_id";
--> statement-breakpoint
UPDATE "monitor_rules" child
SET "owner_user_id" = parent."owner_user_id"
FROM "notification_channels" parent
WHERE child."platform" = parent."platform"
  AND child."channel_config_id" = parent."channel_config_id"
  AND child."owner_user_id" <> parent."owner_user_id";
--> statement-breakpoint
UPDATE "push_jobs" child
SET "owner_user_id" = parent."owner_user_id"
FROM "notification_channels" parent
WHERE child."platform" = parent."platform"
  AND child."channel_config_id" = parent."channel_config_id"
  AND child."owner_user_id" <> parent."owner_user_id";

-- A pre-tenant rule could point at a target from a different platform/channel.
-- Such a route was never deliverable; remove it before installing the scoped FK.
--> statement-breakpoint
DELETE FROM "monitor_rules" rule
WHERE NOT EXISTS (
  SELECT 1 FROM "push_targets" target
  WHERE target."id" = rule."target_id"
    AND target."owner_user_id" = rule."owner_user_id"
    AND target."platform" = rule."platform"
    AND target."channel_config_id" = rule."channel_config_id"
);

-- Rows with unsupported platform names cannot belong to the new channel graph.
-- Remove live configuration and only then remove unusable historical jobs.
--> statement-breakpoint
DELETE FROM "monitor_rules" WHERE "platform" NOT IN ('telegram', 'discord');
--> statement-breakpoint
DELETE FROM "push_targets" WHERE "platform" NOT IN ('telegram', 'discord');
--> statement-breakpoint
DELETE FROM "whitelist_grants" WHERE "platform" NOT IN ('telegram', 'discord');
--> statement-breakpoint
DELETE FROM "push_jobs" WHERE "platform" NOT IN ('telegram', 'discord');

-- Repair pre-existing core orphans before adding NOT VALID constraints. The
-- constraints are validated after creation so table scans do not extend the
-- strongest lock window.
--> statement-breakpoint
DELETE FROM "messages" m
WHERE NOT EXISTS (
  SELECT 1 FROM "groups" g
  WHERE g."account_id" = m."account_id" AND g."group_id" = m."group_id"
);
--> statement-breakpoint
DELETE FROM "message_assets" a
WHERE NOT EXISTS (
  SELECT 1 FROM "messages" m
  WHERE m."account_id" = a."account_id" AND m."group_id" = a."group_id" AND m."message_id" = a."message_id"
);
--> statement-breakpoint
DELETE FROM "message_embeddings" e
WHERE NOT EXISTS (
  SELECT 1 FROM "messages" m
  WHERE m."account_id" = e."account_id" AND m."group_id" = e."group_id" AND m."message_id" = e."message_id"
);
--> statement-breakpoint
DELETE FROM "alert_events" e
WHERE NOT EXISTS (
  SELECT 1 FROM "messages" m
  WHERE m."account_id" = e."account_id" AND m."group_id" = e."group_id" AND m."message_id" = e."message_id"
);
--> statement-breakpoint
DELETE FROM "rule_hits" h
WHERE NOT EXISTS (
  SELECT 1 FROM "messages" m
  WHERE m."account_id" = h."account_id" AND m."group_id" = h."group_id" AND m."message_id" = h."message_id"
);
--> statement-breakpoint
DELETE FROM "history_jobs" j
WHERE NOT EXISTS (
  SELECT 1 FROM "groups" g
  WHERE g."account_id" = j."account_id" AND g."group_id" = j."group_id"
);
--> statement-breakpoint
DELETE FROM "crawl_commands" c
WHERE NOT EXISTS (
  SELECT 1 FROM "groups" g
  WHERE g."account_id" = c."account_id" AND g."group_id" = c."group_id"
);
--> statement-breakpoint
DELETE FROM "crawl_sessions" s
WHERE NOT EXISTS (
  SELECT 1 FROM "groups" g
  WHERE g."account_id" = s."account_id" AND g."group_id" = s."group_id"
);
--> statement-breakpoint
DELETE FROM "group_members" gm
WHERE NOT EXISTS (
  SELECT 1 FROM "groups" g
  WHERE g."account_id" = gm."account_id" AND g."group_id" = gm."group_id"
);
--> statement-breakpoint
DELETE FROM "users" u
WHERE NOT EXISTS (SELECT 1 FROM "accounts" a WHERE a."account_id" = u."account_id");
--> statement-breakpoint
DELETE FROM "groups" g
WHERE NOT EXISTS (SELECT 1 FROM "accounts" a WHERE a."account_id" = g."account_id");
--> statement-breakpoint
UPDATE "account_onboarding_sessions" s
SET "account_id" = NULL
WHERE s."account_id" IS NOT NULL
  AND NOT EXISTS (SELECT 1 FROM "accounts" a WHERE a."account_id" = s."account_id");

-- Database-enforced profile allocation removes the check-then-write race.
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_accounts_profile_dir" ON "accounts" ("profile_dir");
--> statement-breakpoint
CREATE UNIQUE INDEX "uq_accounts_config_id" ON "accounts" ("config_id")
  WHERE "config_id" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "push_targets"
  ADD CONSTRAINT "uq_push_targets_rule_scope"
  UNIQUE ("id", "owner_user_id", "platform", "channel_config_id");

-- Replace weak foreign keys with cascading, scope-aware invariants.
--> statement-breakpoint
ALTER TABLE "message_embeddings" DROP CONSTRAINT IF EXISTS "message_embeddings_message_fk";
--> statement-breakpoint
ALTER TABLE "monitor_rules" DROP CONSTRAINT IF EXISTS "monitor_rules_target_fk";

--> statement-breakpoint
ALTER TABLE "groups" ADD CONSTRAINT "groups_account_fk"
  FOREIGN KEY ("account_id") REFERENCES "accounts"("account_id")
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_account_fk"
  FOREIGN KEY ("account_id") REFERENCES "accounts"("account_id")
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_group_fk"
  FOREIGN KEY ("account_id", "group_id") REFERENCES "groups"("account_id", "group_id")
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "message_assets" ADD CONSTRAINT "message_assets_message_fk"
  FOREIGN KEY ("account_id", "group_id", "message_id")
  REFERENCES "messages"("account_id", "group_id", "message_id")
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "message_embeddings" ADD CONSTRAINT "message_embeddings_message_fk"
  FOREIGN KEY ("account_id", "group_id", "message_id")
  REFERENCES "messages"("account_id", "group_id", "message_id")
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "history_jobs" ADD CONSTRAINT "history_jobs_group_fk"
  FOREIGN KEY ("account_id", "group_id") REFERENCES "groups"("account_id", "group_id")
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "crawl_commands" ADD CONSTRAINT "crawl_commands_group_fk"
  FOREIGN KEY ("account_id", "group_id") REFERENCES "groups"("account_id", "group_id")
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "crawl_sessions" ADD CONSTRAINT "crawl_sessions_group_fk"
  FOREIGN KEY ("account_id", "group_id") REFERENCES "groups"("account_id", "group_id")
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "group_members" ADD CONSTRAINT "group_members_group_fk"
  FOREIGN KEY ("account_id", "group_id") REFERENCES "groups"("account_id", "group_id")
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "alert_events" ADD CONSTRAINT "alert_events_message_fk"
  FOREIGN KEY ("account_id", "group_id", "message_id")
  REFERENCES "messages"("account_id", "group_id", "message_id")
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "account_onboarding_sessions" ADD CONSTRAINT "onboarding_account_fk"
  FOREIGN KEY ("account_id") REFERENCES "accounts"("account_id")
  ON UPDATE CASCADE ON DELETE SET NULL NOT VALID;

--> statement-breakpoint
ALTER TABLE "push_targets" ADD CONSTRAINT "push_targets_channel_scope_fk"
  FOREIGN KEY ("platform", "channel_config_id", "owner_user_id")
  REFERENCES "notification_channels"("platform", "channel_config_id", "owner_user_id")
  ON UPDATE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "whitelist_grants" ADD CONSTRAINT "whitelist_grants_channel_scope_fk"
  FOREIGN KEY ("platform", "channel_config_id", "owner_user_id")
  REFERENCES "notification_channels"("platform", "channel_config_id", "owner_user_id")
  ON UPDATE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "monitor_rules" ADD CONSTRAINT "monitor_rules_target_scope_fk"
  FOREIGN KEY ("target_id", "owner_user_id", "platform", "channel_config_id")
  REFERENCES "push_targets"("id", "owner_user_id", "platform", "channel_config_id")
  ON UPDATE CASCADE ON DELETE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "monitor_rules" ADD CONSTRAINT "monitor_rules_channel_scope_fk"
  FOREIGN KEY ("platform", "channel_config_id", "owner_user_id")
  REFERENCES "notification_channels"("platform", "channel_config_id", "owner_user_id")
  ON UPDATE CASCADE NOT VALID;
--> statement-breakpoint
ALTER TABLE "push_jobs" ADD CONSTRAINT "push_jobs_channel_scope_fk"
  FOREIGN KEY ("platform", "channel_config_id", "owner_user_id")
  REFERENCES "notification_channels"("platform", "channel_config_id", "owner_user_id")
  ON UPDATE CASCADE NOT VALID;

-- Validate after all repairs are complete.
--> statement-breakpoint
ALTER TABLE "groups" VALIDATE CONSTRAINT "groups_account_fk";
--> statement-breakpoint
ALTER TABLE "users" VALIDATE CONSTRAINT "users_account_fk";
--> statement-breakpoint
ALTER TABLE "messages" VALIDATE CONSTRAINT "messages_group_fk";
--> statement-breakpoint
ALTER TABLE "message_assets" VALIDATE CONSTRAINT "message_assets_message_fk";
--> statement-breakpoint
ALTER TABLE "message_embeddings" VALIDATE CONSTRAINT "message_embeddings_message_fk";
--> statement-breakpoint
ALTER TABLE "history_jobs" VALIDATE CONSTRAINT "history_jobs_group_fk";
--> statement-breakpoint
ALTER TABLE "crawl_commands" VALIDATE CONSTRAINT "crawl_commands_group_fk";
--> statement-breakpoint
ALTER TABLE "crawl_sessions" VALIDATE CONSTRAINT "crawl_sessions_group_fk";
--> statement-breakpoint
ALTER TABLE "group_members" VALIDATE CONSTRAINT "group_members_group_fk";
--> statement-breakpoint
ALTER TABLE "alert_events" VALIDATE CONSTRAINT "alert_events_message_fk";
--> statement-breakpoint
ALTER TABLE "account_onboarding_sessions" VALIDATE CONSTRAINT "onboarding_account_fk";
--> statement-breakpoint
ALTER TABLE "push_targets" VALIDATE CONSTRAINT "push_targets_channel_scope_fk";
--> statement-breakpoint
ALTER TABLE "whitelist_grants" VALIDATE CONSTRAINT "whitelist_grants_channel_scope_fk";
--> statement-breakpoint
ALTER TABLE "monitor_rules" VALIDATE CONSTRAINT "monitor_rules_target_scope_fk";
--> statement-breakpoint
ALTER TABLE "monitor_rules" VALIDATE CONSTRAINT "monitor_rules_channel_scope_fk";
--> statement-breakpoint
ALTER TABLE "push_jobs" VALIDATE CONSTRAINT "push_jobs_channel_scope_fk";

-- token_hash is already unique, so the wider token-leading index is redundant.
--> statement-breakpoint
DROP INDEX IF EXISTS "idx_user_sessions_token_active";
