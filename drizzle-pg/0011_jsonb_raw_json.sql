-- Migrate all raw_json columns from text to jsonb.
-- The USING clause parses the stored text as JSON in-place.
-- This will fail if any row contains syntactically invalid JSON.
ALTER TABLE "accounts"       ALTER COLUMN "raw_json" TYPE jsonb USING "raw_json"::jsonb;
--> statement-breakpoint
ALTER TABLE "groups"         ALTER COLUMN "raw_json" TYPE jsonb USING "raw_json"::jsonb;
--> statement-breakpoint
ALTER TABLE "users"          ALTER COLUMN "raw_json" TYPE jsonb USING "raw_json"::jsonb;
--> statement-breakpoint
ALTER TABLE "messages"       ALTER COLUMN "raw_json" TYPE jsonb USING "raw_json"::jsonb;
--> statement-breakpoint
ALTER TABLE "message_assets" ALTER COLUMN "raw_json" TYPE jsonb USING "raw_json"::jsonb;
--> statement-breakpoint
ALTER TABLE "user_profiles"  ALTER COLUMN "raw_json" TYPE jsonb USING "raw_json"::jsonb;
