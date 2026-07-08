ALTER TABLE "monitor_rules"
ADD COLUMN "ingest_sources" jsonb NOT NULL DEFAULT '["realtime", "latest-poll"]'::jsonb;
