PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_reports` (
	`execution_id` text NOT NULL,
	`kind` text NOT NULL,
	`lease_id` text NOT NULL,
	`body` text NOT NULL,
	PRIMARY KEY(`execution_id`, `kind`),
	CONSTRAINT "reports_kind_ck" CHECK("__new_reports"."kind" IN ('job_started','job_publishing','branch_pushed','job_published','job_finished'))
);
--> statement-breakpoint
INSERT INTO `__new_reports`("execution_id", "kind", "lease_id", "body") SELECT "execution_id", "kind", "lease_id", "body" FROM `reports` WHERE "kind" <> 'publication';--> statement-breakpoint
DROP TABLE `reports`;--> statement-breakpoint
ALTER TABLE `__new_reports` RENAME TO `reports`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
ALTER TABLE `executions` ADD `work` text;