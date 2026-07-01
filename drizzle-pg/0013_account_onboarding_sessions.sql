CREATE TABLE "account_onboarding_sessions" (
	"id" serial PRIMARY KEY NOT NULL,
	"label" text DEFAULT '' NOT NULL,
	"mode" text DEFAULT 'qr' NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"phone" text,
	"code_input" text,
	"code_requested_at" integer,
	"qr_image" text,
	"qr_expires_at" integer,
	"account_id" text,
	"profile_dir" text,
	"error" text,
	"claimed_at" integer,
	"created_at" integer NOT NULL,
	"updated_at" integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX "idx_onboarding_status_created" ON "account_onboarding_sessions" USING btree ("status","created_at");
