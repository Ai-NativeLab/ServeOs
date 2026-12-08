-- Hand-written (orders' indexes are not in the drizzle schema; see 0037, 0059).
-- The per-landing-page order count (#239) reads orders by landing_page_id.
-- Partial: only orders placed on a landing page are indexed, so it stays
-- small; the column is new (0065), so at deploy time no row qualifies.
--
-- NOT built CONCURRENTLY: src/db/run-migrations.ts runs every migration
-- inside one transaction, where CREATE INDEX CONCURRENTLY is not allowed. A
-- plain CREATE INDEX holds a SHARE lock on "orders" while it scans the table,
-- which blocks new orders (inserts) and status changes (updates) for the
-- length of the scan — reads are unaffected. DEPLOY THIS IN A QUIET WINDOW
-- (lowest order traffic); see the landing pages spec, §4. lock_timeout makes
-- the migration give up rather than queue behind a long transaction while
-- every order write queues behind it.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
CREATE INDEX "orders_landing_page" ON "orders" USING btree ("tenant_id", "landing_page_id") WHERE "landing_page_id" IS NOT NULL;
