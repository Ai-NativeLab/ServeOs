-- lock_timeout (added in review, before this branch merged or deployed): adding
-- a nullable column with no default is catalog-only, but it needs an ACCESS
-- EXCLUSIVE lock on "orders"; queued behind a long transaction it would block
-- every order read and write behind it. Give up after 5s instead (the deploy
-- fails and is retried) rather than stall checkout.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "landing_page_id" uuid;