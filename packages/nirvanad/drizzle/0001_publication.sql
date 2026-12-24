ALTER TABLE `executions` ADD `publication` text;--> statement-breakpoint
ALTER TABLE `executions` ADD `branch` text;--> statement-breakpoint
ALTER TABLE `executions` ADD `commit` text;--> statement-breakpoint
ALTER TABLE `executions` ADD `pr` text;--> statement-breakpoint
UPDATE `executions` SET `publication` = 'publishing' WHERE `agent` IS NOT NULL AND `job_id` IN (SELECT `id` FROM `jobs` WHERE `status` = 'publishing');--> statement-breakpoint
ALTER TABLE `executions` DROP COLUMN `publishing`;