CREATE TABLE IF NOT EXISTS "app_users" (
  "id" text PRIMARY KEY NOT NULL,
  "username" text NOT NULL UNIQUE,
  "password_hash" text,
  "role" text NOT NULL DEFAULT 'user',
  "status" text NOT NULL DEFAULT 'pending',
  "last_login_at" integer,
  "created_at" integer NOT NULL,
  "updated_at" integer NOT NULL,
  CONSTRAINT "app_users_username_format_check" CHECK ("username" ~ '^[a-z0-9][a-z0-9_.-]{2,31}$'),
  CONSTRAINT "app_users_role_check" CHECK ("role" IN ('admin', 'user')),
  CONSTRAINT "app_users_status_check" CHECK ("status" IN ('pending', 'active', 'disabled')),
  CONSTRAINT "app_users_active_password_check" CHECK ("status" = 'pending' OR "password_hash" IS NOT NULL)
);

INSERT INTO "app_users" (
  "id", "username", "password_hash", "role", "status", "created_at", "updated_at"
) VALUES (
  'legacy-owner', 'admin', NULL, 'admin', 'pending',
  extract(epoch from now())::int, extract(epoch from now())::int
) ON CONFLICT ("id") DO NOTHING;

CREATE INDEX IF NOT EXISTS "idx_app_users_status_created"
  ON "app_users" ("status", "created_at");

CREATE TABLE IF NOT EXISTS "user_sessions" (
  "id" serial PRIMARY KEY NOT NULL,
  "user_id" text NOT NULL,
  "token_hash" text NOT NULL UNIQUE,
  "expires_at" integer NOT NULL,
  "last_seen_at" integer NOT NULL,
  "revoked_at" integer,
  "user_agent" text,
  "created_at" integer NOT NULL,
  CONSTRAINT "user_sessions_user_fk"
    FOREIGN KEY ("user_id") REFERENCES "app_users"("id") ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS "idx_user_sessions_user_active"
  ON "user_sessions" ("user_id", "revoked_at", "expires_at");
CREATE INDEX IF NOT EXISTS "idx_user_sessions_token_active"
  ON "user_sessions" ("token_hash", "revoked_at", "expires_at");

ALTER TABLE "api_tokens" ADD COLUMN IF NOT EXISTS "owner_user_id" text NOT NULL DEFAULT 'legacy-owner';
ALTER TABLE "accounts" ADD COLUMN IF NOT EXISTS "owner_user_id" text NOT NULL DEFAULT 'legacy-owner';
ALTER TABLE "account_onboarding_sessions" ADD COLUMN IF NOT EXISTS "owner_user_id" text NOT NULL DEFAULT 'legacy-owner';
ALTER TABLE "telegram_bots" ADD COLUMN IF NOT EXISTS "owner_user_id" text NOT NULL DEFAULT 'legacy-owner';
ALTER TABLE "discord_configs" ADD COLUMN IF NOT EXISTS "owner_user_id" text NOT NULL DEFAULT 'legacy-owner';
ALTER TABLE "push_targets" ADD COLUMN IF NOT EXISTS "owner_user_id" text NOT NULL DEFAULT 'legacy-owner';
ALTER TABLE "whitelist_grants" ADD COLUMN IF NOT EXISTS "owner_user_id" text NOT NULL DEFAULT 'legacy-owner';
ALTER TABLE "auth_codes" ADD COLUMN IF NOT EXISTS "owner_user_id" text NOT NULL DEFAULT 'legacy-owner';
ALTER TABLE "monitor_rules" ADD COLUMN IF NOT EXISTS "owner_user_id" text NOT NULL DEFAULT 'legacy-owner';
ALTER TABLE "push_jobs" ADD COLUMN IF NOT EXISTS "owner_user_id" text NOT NULL DEFAULT 'legacy-owner';
ALTER TABLE "activity_logs" ADD COLUMN IF NOT EXISTS "owner_user_id" text NOT NULL DEFAULT 'legacy-owner';

-- The defaults above perform the one-time historical backfill. New writes must
-- provide an owner explicitly so direct SQL cannot silently create legacy data.
ALTER TABLE "api_tokens" ALTER COLUMN "owner_user_id" DROP DEFAULT;
ALTER TABLE "accounts" ALTER COLUMN "owner_user_id" DROP DEFAULT;
ALTER TABLE "account_onboarding_sessions" ALTER COLUMN "owner_user_id" DROP DEFAULT;
ALTER TABLE "telegram_bots" ALTER COLUMN "owner_user_id" DROP DEFAULT;
ALTER TABLE "discord_configs" ALTER COLUMN "owner_user_id" DROP DEFAULT;
ALTER TABLE "push_targets" ALTER COLUMN "owner_user_id" DROP DEFAULT;
ALTER TABLE "whitelist_grants" ALTER COLUMN "owner_user_id" DROP DEFAULT;
ALTER TABLE "auth_codes" ALTER COLUMN "owner_user_id" DROP DEFAULT;
ALTER TABLE "monitor_rules" ALTER COLUMN "owner_user_id" DROP DEFAULT;
ALTER TABLE "push_jobs" ALTER COLUMN "owner_user_id" DROP DEFAULT;
ALTER TABLE "activity_logs" ALTER COLUMN "owner_user_id" DROP DEFAULT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'api_tokens_owner_user_fk' AND conrelid = 'api_tokens'::regclass) THEN
    ALTER TABLE "api_tokens" ADD CONSTRAINT "api_tokens_owner_user_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'accounts_owner_user_fk' AND conrelid = 'accounts'::regclass) THEN
    ALTER TABLE "accounts" ADD CONSTRAINT "accounts_owner_user_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'onboarding_owner_user_fk' AND conrelid = 'account_onboarding_sessions'::regclass) THEN
    ALTER TABLE "account_onboarding_sessions" ADD CONSTRAINT "onboarding_owner_user_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'telegram_bots_owner_user_fk' AND conrelid = 'telegram_bots'::regclass) THEN
    ALTER TABLE "telegram_bots" ADD CONSTRAINT "telegram_bots_owner_user_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'discord_configs_owner_user_fk' AND conrelid = 'discord_configs'::regclass) THEN
    ALTER TABLE "discord_configs" ADD CONSTRAINT "discord_configs_owner_user_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'push_targets_owner_user_fk' AND conrelid = 'push_targets'::regclass) THEN
    ALTER TABLE "push_targets" ADD CONSTRAINT "push_targets_owner_user_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'whitelist_grants_owner_user_fk' AND conrelid = 'whitelist_grants'::regclass) THEN
    ALTER TABLE "whitelist_grants" ADD CONSTRAINT "whitelist_grants_owner_user_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'auth_codes_owner_user_fk' AND conrelid = 'auth_codes'::regclass) THEN
    ALTER TABLE "auth_codes" ADD CONSTRAINT "auth_codes_owner_user_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'monitor_rules_owner_user_fk' AND conrelid = 'monitor_rules'::regclass) THEN
    ALTER TABLE "monitor_rules" ADD CONSTRAINT "monitor_rules_owner_user_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'push_jobs_owner_user_fk' AND conrelid = 'push_jobs'::regclass) THEN
    ALTER TABLE "push_jobs" ADD CONSTRAINT "push_jobs_owner_user_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id");
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'activity_logs_owner_user_fk' AND conrelid = 'activity_logs'::regclass) THEN
    ALTER TABLE "activity_logs" ADD CONSTRAINT "activity_logs_owner_user_fk" FOREIGN KEY ("owner_user_id") REFERENCES "app_users"("id");
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS "idx_api_tokens_owner_created" ON "api_tokens" ("owner_user_id", "created_at");
CREATE INDEX IF NOT EXISTS "idx_accounts_owner_archived" ON "accounts" ("owner_user_id", "archived_at", "updated_at");
CREATE INDEX IF NOT EXISTS "idx_onboarding_owner_created" ON "account_onboarding_sessions" ("owner_user_id", "created_at");
CREATE INDEX IF NOT EXISTS "idx_telegram_bots_owner" ON "telegram_bots" ("owner_user_id", "id");
CREATE INDEX IF NOT EXISTS "idx_discord_configs_owner" ON "discord_configs" ("owner_user_id", "id");
CREATE INDEX IF NOT EXISTS "idx_push_targets_owner" ON "push_targets" ("owner_user_id", "id");
CREATE INDEX IF NOT EXISTS "idx_whitelist_grants_owner" ON "whitelist_grants" ("owner_user_id", "id");
CREATE INDEX IF NOT EXISTS "idx_auth_codes_owner" ON "auth_codes" ("owner_user_id", "id");
CREATE INDEX IF NOT EXISTS "idx_monitor_rules_owner" ON "monitor_rules" ("owner_user_id", "id");
CREATE INDEX IF NOT EXISTS "idx_push_jobs_owner" ON "push_jobs" ("owner_user_id", "created_at");
CREATE INDEX IF NOT EXISTS "idx_activity_logs_owner" ON "activity_logs" ("owner_user_id", "created_at");
