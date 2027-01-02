CREATE TABLE `page_readings` (
	`id` integer PRIMARY KEY AUTOINCREMENT NOT NULL,
	`key` text NOT NULL,
	`session` text NOT NULL,
	`url` text NOT NULL,
	`question` text NOT NULL,
	`unattended` integer NOT NULL,
	`state` text NOT NULL,
	`due_at` text NOT NULL,
	`approval_id` integer,
	`card_id` integer,
	`approved_at` text,
	`pid` integer,
	`pid_start` text,
	`started_at` text,
	`no_window_since` text,
	`attempts` integer DEFAULT 0 NOT NULL,
	`conversation` text,
	`pages` text DEFAULT '[]' NOT NULL,
	`remarks` text,
	`error` text,
	`created_at` text NOT NULL,
	`ended_at` text,
	`told_at` text,
	`purged_at` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `page_readings_key_unique` ON `page_readings` (`key`);--> statement-breakpoint
CREATE INDEX `page_readings_state` ON `page_readings` (`state`);--> statement-breakpoint
CREATE INDEX `page_readings_session` ON `page_readings` (`session`);