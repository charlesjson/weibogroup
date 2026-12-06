ALTER TABLE "direct_message_threads"
  ADD COLUMN IF NOT EXISTS "is_unfollowed" integer NOT NULL DEFAULT 0;
