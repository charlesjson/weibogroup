ALTER TABLE "api_tokens"
ADD COLUMN "request_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "api_tokens"
ADD COLUMN "error_count" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "api_tokens"
ADD COLUMN "total_duration_ms" bigint DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "api_tokens"
ADD COLUMN "last_status_code" integer;
--> statement-breakpoint
CREATE TABLE "api_token_audit_logs" (
  "id" serial PRIMARY KEY NOT NULL,
  "token_id" integer NOT NULL,
  "request_id" text NOT NULL,
  "method" text NOT NULL,
  "route" text NOT NULL,
  "operation_id" text,
  "account_id" text,
  "group_id" text,
  "status_code" integer NOT NULL,
  "duration_ms" integer NOT NULL,
  "error_code" text,
  "created_at" integer NOT NULL,
  CONSTRAINT "api_token_audit_token_fk" FOREIGN KEY ("token_id") REFERENCES "api_tokens"("id") ON DELETE CASCADE
);
--> statement-breakpoint
CREATE INDEX "idx_api_token_audit_token_created"
ON "api_token_audit_logs" ("token_id", "created_at" DESC, "id" DESC);
--> statement-breakpoint
CREATE INDEX "idx_api_token_audit_token_status_created"
ON "api_token_audit_logs" ("token_id", "status_code", "created_at" DESC);
