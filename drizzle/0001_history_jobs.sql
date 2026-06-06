CREATE TABLE `history_jobs` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`account_id` text NOT NULL,
	`group_id` text NOT NULL,
	`status` text DEFAULT 'queued' NOT NULL,
	`request_count` integer DEFAULT 20 NOT NULL,
	`requested_pages` integer DEFAULT 1 NOT NULL,
	`fetched_count` integer DEFAULT 0 NOT NULL,
	`saved_count` integer DEFAULT 0 NOT NULL,
	`exhausted` integer DEFAULT 0 NOT NULL,
	`cursor_mid` text,
	`error` text,
	`created_at` integer NOT NULL,
	`started_at` integer,
	`finished_at` integer,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_history_jobs_status_created` ON `history_jobs` (`status`,`created_at`);
--> statement-breakpoint
CREATE INDEX `idx_history_jobs_account_group_updated` ON `history_jobs` (`account_id`,`group_id`,`updated_at`);
