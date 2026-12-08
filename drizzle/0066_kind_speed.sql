-- Hand-added: give up rather than queue. Re-pointing the foreign key takes a
-- SHARE ROW EXCLUSIVE lock on "products" (briefly; landing_pages is new and
-- small), and a lock request queued behind a long transaction would block
-- every product write behind it. Scoped to this migration's transaction.
SET LOCAL lock_timeout = '5s';--> statement-breakpoint
ALTER TABLE "landing_pages" DROP CONSTRAINT "landing_pages_product_id_products_id_fk";
--> statement-breakpoint
ALTER TABLE "landing_pages" ALTER COLUMN "product_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "landing_pages" ADD CONSTRAINT "landing_pages_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE set null ON UPDATE no action;