CREATE TABLE IF NOT EXISTS "matcher_backfill_state" (
	"state_key" text PRIMARY KEY NOT NULL,
	"full_sweep_done" boolean NOT NULL DEFAULT false,
	"full_sweep_done_at" bigint,
	"cursor_account_id" text NOT NULL DEFAULT '',
	"cursor_group_id" text NOT NULL DEFAULT '',
	"cursor_message_id" text NOT NULL DEFAULT '',
	"cursor_id" bigint NOT NULL DEFAULT 0,
	"last_window_at" bigint,
	"updated_at" bigint NOT NULL DEFAULT 0
);
