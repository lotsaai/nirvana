CREATE TABLE `executions` (
	`id` text PRIMARY KEY NOT NULL,
	`lease_id` text NOT NULL,
	`lease` text DEFAULT 'held' NOT NULL,
	`lease_ttl` integer NOT NULL,
	`grant` text NOT NULL,
	`step` text DEFAULT 'claimed' NOT NULL,
	`workspace` text,
	`agent` text,
	`branch` text,
	`commit` text,
	`message` text,
	`result` text,
	CONSTRAINT "executions_step_ck" CHECK("executions"."step" IN ('claimed','prepared','ended','uploaded','merged','pushed','finished'))
);
--> statement-breakpoint
CREATE TABLE `reports` (
	`execution_id` text NOT NULL,
	`kind` text NOT NULL,
	`lease_id` text NOT NULL,
	`body` text NOT NULL,
	PRIMARY KEY(`execution_id`, `kind`),
	CONSTRAINT "reports_kind_ck" CHECK("reports"."kind" IN ('job_started','job_publishing','publication','job_finished'))
);
--> statement-breakpoint
CREATE TABLE `runs` (
	`execution_id` text NOT NULL,
	`role` text NOT NULL,
	`agent_session_id` text,
	`pid` integer,
	`pid_start` integer,
	`resumes` integer DEFAULT 0 NOT NULL,
	`stop_reason` text,
	`usage` text NOT NULL,
	`end` text,
	PRIMARY KEY(`execution_id`, `role`),
	CONSTRAINT "runs_role_ck" CHECK("runs"."role" IN ('job','publishing')),
	CONSTRAINT "runs_stop_ck" CHECK("runs"."stop_reason" IS NULL OR "runs"."stop_reason" IN ('hang','cancel','stale_lease'))
);
