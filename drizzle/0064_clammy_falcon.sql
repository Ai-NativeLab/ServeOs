CREATE TABLE "product_bundle_components" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"bundle_product_id" uuid NOT NULL,
	"component_product_id" uuid NOT NULL,
	"component_variant_id" uuid,
	"quantity" integer NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_item_bundles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"order_item_id" uuid NOT NULL,
	"bundle_product_id" uuid NOT NULL,
	"bundle_line" integer NOT NULL,
	"bundle_quantity" integer NOT NULL,
	"name_en" text NOT NULL,
	"name_ar" text NOT NULL,
	"bundle_discount" numeric DEFAULT '0' NOT NULL
);
--> statement-breakpoint
ALTER TABLE "product_bundle_components" ADD CONSTRAINT "product_bundle_components_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_bundle_components" ADD CONSTRAINT "product_bundle_components_bundle_product_id_products_id_fk" FOREIGN KEY ("bundle_product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_bundle_components" ADD CONSTRAINT "product_bundle_components_component_product_id_products_id_fk" FOREIGN KEY ("component_product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_bundle_components" ADD CONSTRAINT "product_bundle_components_component_variant_id_product_variants_id_fk" FOREIGN KEY ("component_variant_id") REFERENCES "public"."product_variants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_bundles" ADD CONSTRAINT "order_item_bundles_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_bundles" ADD CONSTRAINT "order_item_bundles_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_bundles" ADD CONSTRAINT "order_item_bundles_order_item_id_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."order_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "product_bundle_components_bundle" ON "product_bundle_components" USING btree ("bundle_product_id");--> statement-breakpoint
CREATE INDEX "product_bundle_components_component" ON "product_bundle_components" USING btree ("component_product_id");--> statement-breakpoint
CREATE INDEX "order_item_bundles_order" ON "order_item_bundles" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "order_item_bundles_bundle" ON "order_item_bundles" USING btree ("tenant_id","bundle_product_id");--> statement-breakpoint
ALTER TABLE "product_bundle_components" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product_bundle_components" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY product_bundle_components_isolation ON "product_bundle_components"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "order_item_bundles" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "order_item_bundles" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY order_item_bundles_isolation ON "order_item_bundles"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
