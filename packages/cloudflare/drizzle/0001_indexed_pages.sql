ALTER TABLE `jobs` ADD `reply_id` text;--> statement-breakpoint
UPDATE jobs SET reply_id = json_extract(coalesce(payload, (
  SELECT group_concat(part, '' ORDER BY offset) FROM payload_chunks
  WHERE kind = 'jobs' AND id = jobs.id
)), '$.job.reply_id');--> statement-breakpoint
CREATE INDEX `jobs_reply` ON `jobs` (`reply_id`,`id`);--> statement-breakpoint
ALTER TABLE `questions` ADD `answered` integer DEFAULT false NOT NULL;--> statement-breakpoint
UPDATE questions SET answered = json_extract(coalesce(payload, (
  SELECT group_concat(part, '' ORDER BY offset) FROM payload_chunks
  WHERE kind = 'questions' AND id = questions.job_id
)), '$.isAnswered');--> statement-breakpoint
CREATE INDEX `questions_answered_comment` ON `questions` (`answered`,`comment_id`);