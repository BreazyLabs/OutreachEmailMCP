CREATE TABLE `account_shares` (
	`account_id` text NOT NULL,
	`org_id` text NOT NULL,
	`tags_json` text,
	`created_at` integer NOT NULL,
	PRIMARY KEY(`account_id`, `org_id`),
	FOREIGN KEY (`account_id`) REFERENCES `accounts`(`id`) ON UPDATE no action ON DELETE cascade,
	FOREIGN KEY (`org_id`) REFERENCES `orgs`(`id`) ON UPDATE no action ON DELETE cascade
);
--> statement-breakpoint
CREATE INDEX `account_shares_org` ON `account_shares` (`org_id`);