ALTER TABLE "monitor_rules" ADD COLUMN IF NOT EXISTS "message_types" jsonb DEFAULT '[]'::jsonb NOT NULL;
