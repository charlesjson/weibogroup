CREATE TABLE "api_tokens" (
  "id" serial PRIMARY KEY NOT NULL,
  "name" text NOT NULL,
  "token_hash" text NOT NULL,
  "prefix" text NOT NULL,
  "scopes" jsonb NOT NULL,
  "expires_at" integer,
  "last_used_at" integer,
  "revoked_at" integer,
  "created_at" integer NOT NULL,
  CONSTRAINT "api_tokens_token_hash_unique" UNIQUE("token_hash"),
  CONSTRAINT "api_tokens_scopes_array" CHECK (jsonb_typeof("scopes") = 'array')
);

CREATE INDEX "idx_api_tokens_created" ON "api_tokens" ("created_at");
CREATE INDEX "idx_api_tokens_active" ON "api_tokens" ("revoked_at", "expires_at");
