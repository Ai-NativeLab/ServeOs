-- Order protection review fixes (G6, #236).
--
-- DEPLOY NOTE (quiet window): these are plain CREATE INDEX, not CONCURRENTLY.
-- This base's migration runner (src/db/run-migrations.ts) applies each file
-- inside one transaction, and CREATE INDEX CONCURRENTLY cannot run inside a
-- transaction block. A plain build takes a SHARE lock: reads continue, but
-- every INSERT/UPDATE/DELETE on "orders" and "order_status_events" waits until
-- the build finishes. Apply this migration in a quiet window (or build the two
-- indexes by hand beforehand with CREATE INDEX CONCURRENTLY IF NOT EXISTS under
-- the same names — the statements below are IF NOT EXISTS and then no-ops).
CREATE INDEX IF NOT EXISTS "order_status_events_order" ON "order_status_events" USING btree ("order_id");--> statement-breakpoint
-- Hand-written (not in the drizzle snapshot), like the other "orders"
-- indexes in 0037 and 0059. Serves the per-phone daily limit (tenant from the
-- row-level policy, the stored number by its spellings, placed_at as a range)
-- and the number's history at this store. Not an expression index on
-- customer_phone_key(): under FORCE row-level security a condition calling
-- that non-LEAKPROOF function never becomes an index condition, and marking it
-- LEAKPROOF needs a superuser. Supersedes "orders_customer_phone" (a prefix of
-- it), which is left in place here and can be dropped in a later release.
CREATE INDEX IF NOT EXISTS "orders_tenant_phone_placed" ON "orders" USING btree ("tenant_id", "customer_phone", "placed_at");
