CREATE TABLE `events` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`seq` integer NOT NULL,
	`type` text NOT NULL,
	`ts` text NOT NULL,
	`payload` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `events_session_seq` ON `events` (`session_id`,`seq`);--> statement-breakpoint
CREATE TABLE `leases` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`worker_id` text NOT NULL,
	`expires_at` integer NOT NULL,
	`released_at` integer,
	`release_reason` text,
	`placement_reason` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`worker_id`) REFERENCES `workers`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "leases_release_ck" CHECK(("leases"."released_at" IS NULL) = ("leases"."release_reason" IS NULL)),
	CONSTRAINT "leases_reason_ck" CHECK("leases"."release_reason" IS NULL OR "leases"."release_reason" IN ('completed','failed','cancelled','expired','released'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `leases_one_active` ON `leases` (`task_id`) WHERE "leases"."released_at" IS NULL;--> statement-breakpoint
CREATE INDEX `leases_task` ON `leases` (`task_id`);--> statement-breakpoint
CREATE INDEX `leases_expiry` ON `leases` (`expires_at`) WHERE "leases"."released_at" IS NULL;--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`task_id` text NOT NULL,
	`lease_id` text NOT NULL,
	`worker_id` text NOT NULL,
	`runner` text NOT NULL,
	`status` text DEFAULT 'running' NOT NULL,
	`last_event_seq` integer DEFAULT 0 NOT NULL,
	`last_activity_at` integer NOT NULL,
	`workspace` text,
	`result` text,
	`created_at` integer NOT NULL,
	FOREIGN KEY (`task_id`) REFERENCES `tasks`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`lease_id`) REFERENCES `leases`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`worker_id`) REFERENCES `workers`(`id`) ON UPDATE no action ON DELETE no action,
	CONSTRAINT "sessions_status_ck" CHECK("sessions"."status" IN ('running','waiting','completed','failed','aborted','interrupted'))
);
--> statement-breakpoint
CREATE UNIQUE INDEX `sessions_lease` ON `sessions` (`lease_id`);--> statement-breakpoint
CREATE INDEX `sessions_task` ON `sessions` (`task_id`);--> statement-breakpoint
CREATE TABLE `tasks` (
	`id` text PRIMARY KEY NOT NULL,
	`title` text NOT NULL,
	`prompt` text NOT NULL,
	`repo` text NOT NULL,
	`base_ref` text NOT NULL,
	`required_tags` text DEFAULT '[]' NOT NULL,
	`runner` text DEFAULT 'any' NOT NULL,
	`limits` text,
	`status` text DEFAULT 'queued' NOT NULL,
	`attempts` integer DEFAULT 0 NOT NULL,
	`created_at` integer NOT NULL,
	`updated_at` integer NOT NULL,
	CONSTRAINT "tasks_status_ck" CHECK("tasks"."status" IN ('queued','leased','running','waiting','done','failed','cancelled'))
);
--> statement-breakpoint
CREATE INDEX `tasks_status_created` ON `tasks` (`status`,`created_at`);--> statement-breakpoint
CREATE TABLE `workers` (
	`id` text PRIMARY KEY NOT NULL,
	`host` text NOT NULL,
	`tags` text DEFAULT '[]' NOT NULL,
	`runners` text DEFAULT '[]' NOT NULL,
	`capacity` text NOT NULL,
	`version` text DEFAULT '' NOT NULL,
	`token_hash` text,
	`last_seen_at` integer,
	`status` text DEFAULT 'offline' NOT NULL
);
