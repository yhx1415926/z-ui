ALTER TABLE `accounts` ADD `tx_defaults` text;--> statement-breakpoint
ALTER TABLE `bills` ADD `phases` text;--> statement-breakpoint
ALTER TABLE `bills` ADD `cancel_after_trial` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `bills` ADD `done` integer DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE `bills` ADD `tax_region` text;--> statement-breakpoint
ALTER TABLE `transactions` ADD `tax_amount` integer;--> statement-breakpoint
ALTER TABLE `transactions` ADD `tax_region` text;