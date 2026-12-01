ALTER TABLE `send_jobs` ADD `provider_thread_id` text;--> statement-breakpoint
ALTER TABLE `webhooks` ADD `payload_version` integer DEFAULT 1 NOT NULL;