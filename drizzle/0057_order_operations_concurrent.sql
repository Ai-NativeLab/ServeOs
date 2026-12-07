-- migrate:no-transaction
-- G7 order operations, part 2 (#227). Runs WITHOUT a transaction (see
-- NO_TRANSACTION_MARKER in src/db/migration-sql.ts): each statement commits on
-- its own so that nothing here holds a lock that blocks writes to `orders`.
-- Every statement is safe to re-run; a failure part-way resumes from the top.
--
-- 1. Validate the assignee foreign key 0056 added NOT VALID. VALIDATE takes a
--    SHARE UPDATE EXCLUSIVE lock: reads and writes carry on.
ALTER TABLE "orders" VALIDATE CONSTRAINT "orders_assigned_user_id_users_id_fk";--> statement-breakpoint
-- 2. The list order + keyset cursor. Built first: the backfill below walks it.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_tenant_placed" ON "orders" USING btree ("tenant_id","placed_at","id");--> statement-breakpoint
CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_tenant_assignee_placed" ON "orders" USING btree ("tenant_id","assigned_user_id","placed_at","id") WHERE "orders"."assigned_user_id" IS NOT NULL;--> statement-breakpoint
-- 3. Backfill is_open = false on closed orders, 5000 rows per transaction.
--    Per tenant, because orders is FORCE ROW LEVEL SECURITY and the migrating
--    role does not bypass it: with no app.tenant_id an UPDATE sees no rows.
--    set_config(..., true) is transaction-local, so it is set again after each
--    COMMIT and never outlives the batch (this runs through a pooler).
--    Only a performance step: until a row is reached it reads `true`, which no
--    query can misread (see orders.isOpen in schema.ts).
DO $$
DECLARE
  t uuid;
  last_at timestamptz;
  last_id uuid;
  edge record;
BEGIN
  FOR t IN SELECT id FROM tenants ORDER BY id LOOP
    last_at := '-infinity';
    last_id := '00000000-0000-0000-0000-000000000000';
    LOOP
      PERFORM set_config('app.tenant_id', t::text, true);
      SELECT b.placed_at, b.id INTO edge FROM (
        SELECT placed_at, id FROM orders
         WHERE tenant_id = t AND (placed_at, id) > (last_at, last_id)
         ORDER BY placed_at, id LIMIT 5000
      ) b ORDER BY b.placed_at DESC, b.id DESC LIMIT 1;
      EXIT WHEN NOT FOUND;
      UPDATE orders SET is_open = false
       WHERE tenant_id = t
         AND (placed_at, id) > (last_at, last_id) AND (placed_at, id) <= (edge.placed_at, edge.id)
         AND is_open AND status IN ('completed', 'rejected', 'cancelled');
      last_at := edge.placed_at;
      last_id := edge.id;
      COMMIT;
    END LOOP;
  END LOOP;
END
$$;--> statement-breakpoint
-- 4. The live queue: only orders still in play. Built last, so it is built
--    small — after the backfill took the closed history out of it.
CREATE INDEX CONCURRENTLY IF NOT EXISTS "orders_tenant_open_placed" ON "orders" USING btree ("tenant_id","placed_at","id") WHERE "orders"."is_open";
