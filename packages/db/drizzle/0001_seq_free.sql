DROP INDEX `events_session_seq`;--> statement-breakpoint
CREATE INDEX `events_session` ON `events` (`session_id`);--> statement-breakpoint
ALTER TABLE `events` DROP COLUMN `seq`;--> statement-breakpoint
ALTER TABLE `sessions` DROP COLUMN `last_event_seq`;