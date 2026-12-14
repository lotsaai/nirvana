CREATE TABLE `outbox` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`seq` integer NOT NULL,
	`type` text NOT NULL,
	`ts` text NOT NULL,
	`payload` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `outbox_session_seq` ON `outbox` (`session_id`,`seq`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`lease_id` text NOT NULL,
	`runner` text NOT NULL,
	`task` text NOT NULL,
	`state` text DEFAULT 'claimed' NOT NULL,
	`workspace` text,
	`opened` integer DEFAULT false NOT NULL,
	`pid` integer,
	`pgid` integer,
	`pid_start` integer,
	`dir` text NOT NULL,
	`log_offset` integer DEFAULT 0 NOT NULL,
	`last_seq` integer DEFAULT 0 NOT NULL,
	`terminal_seq` integer,
	`acked_seq` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "sessions_state_ck" CHECK("sessions"."state" IN ('claimed','preparing','spawning','running','settled','closed','interrupted'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_lease` ON `sessions` (`lease_id`);--> statement-breakpoint
CREATE INDEX `sessions_task` ON `sessions` (`task_id`);