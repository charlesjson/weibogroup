-- Catch-up integrity hardening (docs/bug-2026-07-15-catchup-integrity-defects.md).
--
-- 1. claim_generation: a fencing token on history_jobs, bumped on every claim, so
--    a stale worker whose lease expired and was re-claimed by another worker can
--    no longer complete/fail/cancel the job it lost (defect 2).
-- 2. idx_crawl_sessions_account_group_id: order crawl sessions by the monotonic
--    insert sequence (id), which survives a backward host-clock step that a
--    created_at ordering does not (defect 1).

ALTER TABLE "history_jobs"
ADD COLUMN "claim_generation" integer DEFAULT 0 NOT NULL;

DROP INDEX IF EXISTS "idx_crawl_sessions_account_group";

CREATE INDEX "idx_crawl_sessions_account_group_id"
ON "crawl_sessions" ("account_id", "group_id", "id");
