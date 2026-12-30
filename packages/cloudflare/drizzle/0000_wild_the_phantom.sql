CREATE TABLE `announcements` (
	`slot` integer PRIMARY KEY NOT NULL,
	`payload` text,
	CONSTRAINT "announcements_singleton" CHECK("announcements"."slot" = 1)
);
--> statement-breakpoint
CREATE TABLE `attempts` (
	`id` text PRIMARY KEY NOT NULL,
	`lease_id` text NOT NULL,
	`job_id` text NOT NULL,
	`worker_id` text NOT NULL,
	`lease` text NOT NULL,
	`payload` text,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`worker_id`) REFERENCES `workers`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "attempts_lease_valid" CHECK("attempts"."lease" in ('active', 'expired', 'finished', 'reassigned', 'cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `attempts_lease_id_unique` ON `attempts` (`lease_id`);--> statement-breakpoint
CREATE INDEX `attempts_job` ON `attempts` (`job_id`,`id`);--> statement-breakpoint
CREATE UNIQUE INDEX `attempts_unreleased_job` ON `attempts` (`job_id`) WHERE lease in ('active', 'expired');--> statement-breakpoint
CREATE TABLE `comments` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`payload` text,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `comments_job` ON `comments` (`job_id`,`id`);--> statement-breakpoint
CREATE TABLE `identity_clock` (
	`slot` integer PRIMARY KEY NOT NULL,
	`last` text NOT NULL,
	CONSTRAINT "identity_clock_singleton" CHECK("identity_clock"."slot" = 1)
);
--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`key` text,
	`status` text NOT NULL,
	`payload` text,
	CONSTRAINT "jobs_status_valid" CHECK("jobs"."status" in ('queued', 'leased', 'running', 'publishing', 'cancelling', 'completed', 'failed', 'cancelled', 'input_required'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `jobs_key_unique` ON `jobs` (`key`);--> statement-breakpoint
CREATE INDEX `jobs_status` ON `jobs` (`status`,`id`);--> statement-breakpoint
CREATE TABLE `payload_chunks` (
	`kind` text NOT NULL,
	`id` text NOT NULL,
	`offset` integer NOT NULL,
	`part` text NOT NULL,
	PRIMARY KEY(`kind`, `id`, `offset`)
);
--> statement-breakpoint
CREATE TABLE `questions` (
	`job_id` text PRIMARY KEY NOT NULL,
	`comment_id` text NOT NULL,
	`payload` text,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`comment_id`) REFERENCES `comments`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `questions_comment_id_unique` ON `questions` (`comment_id`);--> statement-breakpoint
CREATE TABLE `workers` (
	`id` text PRIMARY KEY NOT NULL,
	`token_hash` text NOT NULL,
	`payload` text
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workers_token_hash_unique` ON `workers` (`token_hash`);