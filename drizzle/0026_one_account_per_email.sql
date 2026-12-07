DROP INDEX `accounts_provider_email`;--> statement-breakpoint
ALTER TABLE `accounts` ADD `uid_validity` integer;--> statement-breakpoint
-- One account per address. Merge the pairs a provider switch used to leave
-- behind (old account disabled, new one active): the survivor is the active
-- one, else the most recently updated. Everything that should outlive the
-- old row moves to the survivor; its tokens, sync state and IMAP index go
-- with it (cascade), they belonged to the old mailbox.
CREATE TEMP TABLE `_acct_merge` AS
SELECT a.`id` AS `old_id`,
  (SELECT b.`id` FROM `accounts` b WHERE lower(b.`email`) = lower(a.`email`)
   ORDER BY (b.`status` = 'active') DESC, b.`updated_at` DESC, b.`id` LIMIT 1) AS `new_id`
FROM `accounts` a;--> statement-breakpoint
DELETE FROM `_acct_merge` WHERE `old_id` = `new_id`;--> statement-breakpoint
UPDATE `smtp_credentials` SET `account_id` = (SELECT `new_id` FROM `_acct_merge` WHERE `old_id` = `account_id`) WHERE `account_id` IN (SELECT `old_id` FROM `_acct_merge`);--> statement-breakpoint
UPDATE `send_jobs` SET `account_id` = (SELECT `new_id` FROM `_acct_merge` WHERE `old_id` = `account_id`) WHERE `account_id` IN (SELECT `old_id` FROM `_acct_merge`);--> statement-breakpoint
UPDATE `webhooks` SET `account_id` = (SELECT `new_id` FROM `_acct_merge` WHERE `old_id` = `account_id`) WHERE `account_id` IN (SELECT `old_id` FROM `_acct_merge`);--> statement-breakpoint
UPDATE OR IGNORE `account_shares` SET `account_id` = (SELECT `new_id` FROM `_acct_merge` WHERE `old_id` = `account_id`) WHERE `account_id` IN (SELECT `old_id` FROM `_acct_merge`);--> statement-breakpoint
UPDATE OR IGNORE `warmup_accounts` SET `account_id` = (SELECT `new_id` FROM `_acct_merge` WHERE `old_id` = `account_id`) WHERE `account_id` IN (SELECT `old_id` FROM `_acct_merge`);--> statement-breakpoint
UPDATE `instantly_accounts` SET `account_id` = (SELECT `new_id` FROM `_acct_merge` WHERE `old_id` = `account_id`) WHERE `account_id` IN (SELECT `old_id` FROM `_acct_merge`);--> statement-breakpoint
UPDATE `activity_log` SET `account_id` = (SELECT `new_id` FROM `_acct_merge` WHERE `old_id` = `account_id`) WHERE `account_id` IN (SELECT `old_id` FROM `_acct_merge`);--> statement-breakpoint
DELETE FROM `warmup_tasks` WHERE `account_id` IN (SELECT `old_id` FROM `_acct_merge`) OR `counterparty_account_id` IN (SELECT `old_id` FROM `_acct_merge`);--> statement-breakpoint
DELETE FROM `accounts` WHERE `id` IN (SELECT `old_id` FROM `_acct_merge`);--> statement-breakpoint
DROP TABLE `_acct_merge`;--> statement-breakpoint
CREATE UNIQUE INDEX `accounts_email` ON `accounts` (`email`);
