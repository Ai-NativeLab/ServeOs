CREATE TABLE "product_images" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"url" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "product_images" ADD CONSTRAINT "product_images_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_images" ADD CONSTRAINT "product_images_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "product_images_product_order" ON "product_images" USING btree ("product_id","sort_order");--> statement-breakpoint
ALTER TABLE "product_images" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product_images" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY product_images_isolation ON "product_images"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
-- backfill:product_images — every existing single image becomes its product's
-- primary (position 0). Both tables are FORCE RLS and the migrating role does
-- not bypass it, so the copy runs one tenant at a time with app.tenant_id set.
-- Idempotent: a product that already has a gallery row is skipped.
DO $$
DECLARE t record;
BEGIN
  FOR t IN SELECT id FROM tenants LOOP
    PERFORM set_config('app.tenant_id', t.id::text, true);
    INSERT INTO product_images (tenant_id, product_id, url, sort_order)
      SELECT p.tenant_id, p.id, p.image_url, 0 FROM products p
      WHERE p.tenant_id = t.id AND p.image_url IS NOT NULL AND p.image_url <> ''
        AND NOT EXISTS (SELECT 1 FROM product_images i WHERE i.product_id = p.id);
  END LOOP;
  PERFORM set_config('app.tenant_id', '', true);
END $$;
