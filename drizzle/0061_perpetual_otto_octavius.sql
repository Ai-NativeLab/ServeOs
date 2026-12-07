CREATE TYPE "public"."promotion_status" AS ENUM('active', 'paused');--> statement-breakpoint
CREATE TYPE "public"."promotion_type" AS ENUM('percentage', 'fixed', 'free_delivery', 'buy_x_get_y');--> statement-breakpoint
CREATE TABLE "order_item_promotions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"order_item_id" uuid NOT NULL,
	"order_promotion_id" uuid NOT NULL,
	"amount" numeric NOT NULL
);
--> statement-breakpoint
CREATE TABLE "order_promotions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"promotion_id" uuid,
	"code" text,
	"name_en" text NOT NULL,
	"name_ar" text DEFAULT '' NOT NULL,
	"type" "promotion_type" NOT NULL,
	"line_discount" numeric DEFAULT '0' NOT NULL,
	"delivery_discount" numeric DEFAULT '0' NOT NULL,
	"customer_id" uuid,
	"customer_phone" text,
	"over_limit" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "promotions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name_en" text NOT NULL,
	"name_ar" text DEFAULT '' NOT NULL,
	"code" text,
	"type" "promotion_type" NOT NULL,
	"value" numeric,
	"buy_quantity" integer,
	"get_quantity" integer,
	"product_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"category_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"get_product_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"get_category_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"branch_ids" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"channels" jsonb DEFAULT '["web","whatsapp","pos"]'::jsonb NOT NULL,
	"min_subtotal" numeric,
	"starts_at" timestamp with time zone,
	"ends_at" timestamp with time zone,
	"schedule" jsonb,
	"usage_limit" integer,
	"per_customer_limit" integer,
	"usage_count" integer DEFAULT 0 NOT NULL,
	"status" "promotion_status" DEFAULT 'active' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"deleted_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "order_item_promotions" ADD CONSTRAINT "order_item_promotions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_promotions" ADD CONSTRAINT "order_item_promotions_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_promotions" ADD CONSTRAINT "order_item_promotions_order_item_id_order_items_id_fk" FOREIGN KEY ("order_item_id") REFERENCES "public"."order_items"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_item_promotions" ADD CONSTRAINT "order_item_promotions_order_promotion_id_order_promotions_id_fk" FOREIGN KEY ("order_promotion_id") REFERENCES "public"."order_promotions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_promotions" ADD CONSTRAINT "order_promotions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_promotions" ADD CONSTRAINT "order_promotions_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_promotions" ADD CONSTRAINT "order_promotions_promotion_id_promotions_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."promotions"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promotions" ADD CONSTRAINT "promotions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "order_item_promotions_order" ON "order_item_promotions" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "order_promotions_promotion" ON "order_promotions" USING btree ("tenant_id","promotion_id");--> statement-breakpoint
CREATE INDEX "order_promotions_order" ON "order_promotions" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "promotions_tenant_code_live" ON "promotions" USING btree ("tenant_id","code") WHERE "promotions"."code" IS NOT NULL AND "promotions"."deleted_at" IS NULL;--> statement-breakpoint
CREATE INDEX "promotions_tenant_live" ON "promotions" USING btree ("tenant_id","status");--> statement-breakpoint
ALTER TABLE "promotions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "promotions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY promotions_isolation ON "promotions"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "order_promotions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "order_promotions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY order_promotions_isolation ON "order_promotions"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "order_item_promotions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "order_item_promotions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY order_item_promotions_isolation ON "order_item_promotions"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
