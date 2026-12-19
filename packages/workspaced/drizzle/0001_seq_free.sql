DROP INDEX `outbox_session_seq`;--> statement-breakpoint
CREATE INDEX `outbox_session` ON `outbox` (`session_id`);--> statement-breakpoint
ALTER TABLE `outbox` DROP COLUMN `seq`;--> statement-breakpoint
ALTER TABLE `sessions` ADD `result_queued` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE `sessions` SET `result_queued` = true WHERE `terminal_seq` IS NOT NULL;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `last_seq`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `terminal_seq`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `acked_seq`;