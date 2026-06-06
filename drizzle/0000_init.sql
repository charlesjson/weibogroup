CREATE TABLE `accounts` (
	`account_id` text PRIMARY KEY NOT NULL,
	`label` text,
	`profile_dir` text NOT NULL,
	`uid` text,
	`screen_name` text,
	`avatar_url` text,
	`enabled` integer DEFAULT 1 NOT NULL,
	`raw_json` text,
	`cookies_json` text,
	`config_id` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE `crawl_state` (
	`account_id` text NOT NULL,
	`group_id` text NOT NULL,
	`newest_mid` text,
	`oldest_mid` text,
	`last_history_at` integer,
	`last_poll_at` integer,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`account_id`, `group_id`)
);
--> statement-breakpoint
CREATE TABLE `group_members` (
	`account_id` text NOT NULL,
	`group_id` text NOT NULL,
	`uid` text NOT NULL,
	`first_seen_at` integer NOT NULL,
	`last_seen_at` integer NOT NULL,
	PRIMARY KEY(`account_id`, `group_id`, `uid`)
);
--> statement-breakpoint
CREATE INDEX `idx_group_members_uid` ON `group_members` (`uid`);--> statement-breakpoint
CREATE TABLE `groups` (
	`account_id` text NOT NULL,
	`group_id` text NOT NULL,
	`name` text NOT NULL,
	`tracked` integer DEFAULT 1 NOT NULL,
	`raw_json` text,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`account_id`, `group_id`)
);
--> statement-breakpoint
CREATE TABLE `message_assets` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`account_id` text NOT NULL,
	`group_id` text NOT NULL,
	`message_id` text NOT NULL,
	`asset_type` text NOT NULL,
	`asset_key` text NOT NULL,
	`url` text,
	`title` text,
	`raw_json` text,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX `message_assets_account_id_group_id_message_id_asset_type_asset_key_unique` ON `message_assets` (`account_id`,`group_id`,`message_id`,`asset_type`,`asset_key`);--> statement-breakpoint
CREATE TABLE `messages` (
	`account_id` text NOT NULL,
	`group_id` text NOT NULL,
	`message_id` text NOT NULL,
	`message_time` integer,
	`sender_uid` text,
	`sender_name` text,
	`content` text,
	`message_type` integer,
	`sub_type` integer,
	`media_type` integer,
	`recall_status` integer,
	`is_system` integer DEFAULT 0 NOT NULL,
	`message_kind` text DEFAULT 'user_message' NOT NULL,
	`raw_json` text NOT NULL,
	`inserted_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`account_id`, `group_id`, `message_id`)
);
--> statement-breakpoint
CREATE INDEX `idx_messages_account_group_time` ON `messages` (`account_id`,`group_id`,`message_time`);--> statement-breakpoint
CREATE INDEX `idx_messages_search` ON `messages` (`content`,`sender_name`,`sender_uid`);--> statement-breakpoint
CREATE INDEX `idx_messages_sender` ON `messages` (`account_id`,`sender_uid`);--> statement-breakpoint
CREATE TABLE `proxy_cache` (
	`cache_key` text PRIMARY KEY NOT NULL,
	`content_type` text NOT NULL,
	`data` blob NOT NULL,
	`expires_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_proxy_cache_expires` ON `proxy_cache` (`expires_at`);--> statement-breakpoint
CREATE TABLE `user_profiles` (
	`uid` text PRIMARY KEY NOT NULL,
	`screen_name` text,
	`gender` text,
	`birthday` text,
	`location` text,
	`education` text,
	`work_experience` text,
	`sunshine_credit` integer,
	`registered_at` text,
	`statuses_count` integer,
	`friends_count` integer,
	`followers_count` integer,
	`description` text,
	`profile_url` text,
	`avatar_url` text,
	`avatar_hd_url` text,
	`weibo_level` integer,
	`member_level` integer,
	`verified` integer DEFAULT 0 NOT NULL,
	`verified_type` integer,
	`verified_reason` text,
	`raw_json` text,
	`scraped_at` integer NOT NULL,
	`updated_at` integer NOT NULL
);
--> statement-breakpoint
CREATE INDEX `idx_user_profiles_screen_name` ON `user_profiles` (`screen_name`);--> statement-breakpoint
CREATE TABLE `users` (
	`account_id` text NOT NULL,
	`uid` text NOT NULL,
	`screen_name` text,
	`profile_url` text,
	`avatar_url` text,
	`raw_json` text NOT NULL,
	`updated_at` integer NOT NULL,
	PRIMARY KEY(`account_id`, `uid`)
);
