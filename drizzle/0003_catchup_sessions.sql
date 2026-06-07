CREATE TABLE `crawl_sessions` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`account_id` text NOT NULL,
	`group_id` text NOT NULL,
	`session_newest` text NOT NULL,
	`session_oldest` text NOT NULL,
	`gap_filled_at` integer,
	`last_poll_at` integer,
	`last_history_at` integer,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_crawl_sessions_account_group` ON `crawl_sessions` (`account_id`,`group_id`,`created_at`);
--> statement-breakpoint
ALTER TABLE `history_jobs` ADD COLUMN `job_kind` text NOT NULL DEFAULT 'manual';
--> statement-breakpoint
ALTER TABLE `history_jobs` ADD COLUMN `target_mid` text;
--> statement-breakpoint
ALTER TABLE `history_jobs` ADD COLUMN `session_id` integer;
--> statement-breakpoint
-- Bootstrap one sealed session per group from existing crawl_state data.
INSERT INTO `crawl_sessions` (account_id, group_id, session_newest, session_oldest, gap_filled_at, last_poll_at, last_history_at, created_at, updated_at)
SELECT
  account_id,
  group_id,
  COALESCE(newest_mid, '0'),
  COALESCE(oldest_mid, newest_mid, '0'),
  unixepoch(),
  last_poll_at,
  last_history_at,
  unixepoch(),
  unixepoch()
FROM crawl_state
WHERE newest_mid IS NOT NULL;
--> statement-breakpoint
DROP TABLE `crawl_state`;
