CREATE EXTENSION IF NOT EXISTS "vector";
--> statement-breakpoint
ALTER TABLE "messages"
ADD COLUMN "embedding_revision" bigint DEFAULT 1 NOT NULL;
--> statement-breakpoint
CREATE TABLE "message_embeddings" (
  "account_id" text NOT NULL,
  "group_id" text NOT NULL,
  "message_id" text NOT NULL,
  "model" text NOT NULL,
  "source_revision" bigint NOT NULL,
  "embedding" vector(1536),
  "status" text DEFAULT 'pending' NOT NULL,
  "attempt_count" integer DEFAULT 0 NOT NULL,
  "next_retry_at" integer DEFAULT 0 NOT NULL,
  "claimed_at" integer,
  "claim_owner" text,
  "last_error" text,
  "embedded_at" integer,
  "updated_at" integer NOT NULL,
  CONSTRAINT "message_embeddings_pk" PRIMARY KEY ("account_id", "group_id", "message_id"),
  CONSTRAINT "message_embeddings_status_check" CHECK ("status" IN ('pending', 'processing', 'ready', 'failed')),
  CONSTRAINT "message_embeddings_message_fk"
    FOREIGN KEY ("account_id", "group_id", "message_id")
    REFERENCES "messages"("account_id", "group_id", "message_id")
    ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX "idx_message_embeddings_work"
ON "message_embeddings" ("status", "next_retry_at", "updated_at");
--> statement-breakpoint
CREATE INDEX "idx_message_embeddings_model"
ON "message_embeddings" ("model", "status");
--> statement-breakpoint
CREATE INDEX "idx_message_embeddings_cosine"
ON "message_embeddings" USING hnsw ("embedding" vector_cosine_ops);
