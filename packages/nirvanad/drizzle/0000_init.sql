CREATE TABLE `comments` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`author` text NOT NULL,
	`text` text NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `comments_job` ON `comments` (`job_id`);--> statement-breakpoint
CREATE TABLE `executions` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`worker_id` text NOT NULL,
	`lease_id` text NOT NULL,
	`agent` text,
	`agent_session_id` text,
	`workspace` text,
	`last_activity_at` integer NOT NULL,
	`publishing` text,
	`result` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`worker_id`) REFERENCES `workers`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`lease_id`) REFERENCES `leases`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `executions_lease` ON `executions` (`lease_id`);--> statement-breakpoint
CREATE INDEX `executions_job` ON `executions` (`job_id`);--> statement-breakpoint
CREATE TABLE `jobs` (
	`id` text PRIMARY KEY NOT NULL,
	`key` text,
	`title` text NOT NULL,
	`prompt` text NOT NULL,
	`repo` text NOT NULL,
	`base_ref` text,
	`target_pr` text,
	`target_branch` text,
	`required_tags` text DEFAULT '{}' NOT NULL,
	`priority` integer DEFAULT 50 NOT NULL,
	`weight` integer DEFAULT 1 NOT NULL,
	`idle_timeout` integer DEFAULT 3600 NOT NULL,
	`reply_id` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`reply_id`) REFERENCES `comments`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "jobs_status_ck" CHECK("jobs"."status" IN ('queued','leased','running','publishing','cancelling','completed','failed','cancelled','input_required')),
	CONSTRAINT "jobs_target_ck" CHECK("jobs"."target_pr" IS NULL OR "jobs"."target_branch" IS NULL)
);
--> statement-breakpoint
CREATE UNIQUE INDEX `jobs_key` ON `jobs` (`key`);--> statement-breakpoint
CREATE UNIQUE INDEX `jobs_one_per_pr` ON `jobs` (`target_pr`) WHERE "jobs"."target_pr" IS NOT NULL AND "jobs"."status" NOT IN ('completed','failed','cancelled','input_required');--> statement-breakpoint
CREATE INDEX `jobs_status` ON `jobs` (`status`);--> statement-breakpoint
CREATE INDEX `jobs_reply` ON `jobs` (`reply_id`);--> statement-breakpoint
CREATE TABLE `leases` (
	`id` text PRIMARY KEY NOT NULL,
	`job_id` text NOT NULL,
	`worker_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`released_at` integer,
	`release_reason` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`job_id`) REFERENCES `jobs`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`worker_id`) REFERENCES `workers`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "leases_release_ck" CHECK(("leases"."released_at" IS NULL) = ("leases"."release_reason" IS NULL)),
	CONSTRAINT "leases_reason_ck" CHECK("leases"."release_reason" IS NULL OR "leases"."release_reason" IN ('finished','reassigned','cancelled'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `leases_one_unreleased` ON `leases` (`job_id`) WHERE "leases"."released_at" IS NULL;--> statement-breakpoint
CREATE INDEX `leases_expiry` ON `leases` (`expires_at`) WHERE "leases"."released_at" IS NULL;--> statement-breakpoint
CREATE TABLE `workers` (
	`id` text PRIMARY KEY NOT NULL,
	`host` text NOT NULL,
	`token` text NOT NULL,
	`version` text,
	`tags` text,
	`capacity` integer
);
--> statement-breakpoint
CREATE UNIQUE INDEX `workers_token` ON `workers` (`token`);