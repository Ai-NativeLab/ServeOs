ALTER TABLE "stock_count_lines" ALTER COLUMN "counted_qty" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_count_lines" ALTER COLUMN "variance_qty" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_count_lines" ADD COLUMN "snapshot_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_count_lines" ADD COLUMN "version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_count_lines" ADD COLUMN "acknowledged_movement_qty" numeric;--> statement-breakpoint
ALTER TABLE "stock_count_lines" ADD COLUMN "movement_qty" numeric;--> statement-breakpoint
ALTER TABLE "stock_counts" ADD COLUMN "cancelled_by_user_id" uuid;--> statement-breakpoint
ALTER TABLE "stock_counts" ADD COLUMN "cancelled_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "stock_counts" ADD COLUMN "revision" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "stock_counts" ADD CONSTRAINT "stock_counts_cancelled_by_user_id_users_id_fk" FOREIGN KEY ("cancelled_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "stock_count_lines_count_item" ON "stock_count_lines" USING btree ("count_id","item_id");--> statement-breakpoint
-- Hand-written data repair. It has to run BEFORE the unique index below, which
-- cannot be built while a location still holds two open counts.
--
-- These tables are under FORCE ROW LEVEL SECURITY, and the migrating role is
-- not exempt everywhere (locally and in CI it is the app role). Without a
-- tenant set, every UPDATE here would match zero rows and the index would then
-- fail on the duplicates it was meant to clear — so the block walks the
-- tenants and sets `app.tenant_id` for each. Every statement also names the
-- tenant explicitly, so it is equally correct under a role that bypasses RLS.
--
--  1. A count line naming ANOTHER tenant's item is deleted. The foreign key
--     accepted it (constraint checks ignore RLS), the count holding it could
--     never be completed, and it blocked deleting the other tenant's item.
--  2. Existing lines get the best available snapshot time: their count's start.
--  3. Where a location holds several open counts, ONE stays open — the one with
--     the most counted lines, then the most recently started — and the rest are
--     cancelled. Cancelling posts nothing, so no stock figure changes; the
--     cancelled counts stay readable as records. No audit event is written for
--     them: the audit trail is hash-chained by the application and cannot be
--     appended to from SQL.
DO $$
DECLARE
  t record;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t.id::text, true);

    DELETE FROM stock_count_lines l
     WHERE l.tenant_id = t.id
       AND NOT EXISTS (
         SELECT 1 FROM inventory_items i WHERE i.id = l.item_id AND i.tenant_id = l.tenant_id);

    UPDATE stock_count_lines l
       SET snapshot_at = c.started_at
      FROM stock_counts c
     WHERE c.id = l.count_id AND l.tenant_id = t.id;

    UPDATE stock_counts c
       SET status = 'cancelled', cancelled_at = now()
     WHERE c.tenant_id = t.id
       AND c.status = 'open'
       AND c.id <> (
         SELECT k.id FROM stock_counts k
          WHERE k.tenant_id = t.id AND k.location_id = c.location_id AND k.status = 'open'
          ORDER BY (SELECT count(*) FROM stock_count_lines l WHERE l.count_id = k.id) DESC,
                   k.started_at DESC, k.id
          LIMIT 1);
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;--> statement-breakpoint
CREATE UNIQUE INDEX "stock_counts_one_open_per_location" ON "stock_counts" USING btree ("location_id") WHERE status = 'open';