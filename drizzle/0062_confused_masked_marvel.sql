ALTER TYPE "public"."fulfillment_type" ADD VALUE 'shipping';--> statement-breakpoint
CREATE TABLE "shipping_zones" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name_en" text NOT NULL,
	"name_ar" text NOT NULL,
	"areas" text[] DEFAULT '{}' NOT NULL,
	"fee" numeric DEFAULT '0' NOT NULL,
	"free_shipping_threshold" numeric,
	"eta_min_days" integer NOT NULL,
	"eta_max_days" integer NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "shipping_zone_id" uuid;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "shipping_zone_name_snapshot" text;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "shipping_address" jsonb;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "shipping_eta_min_days" integer;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "shipping_eta_max_days" integer;--> statement-breakpoint
ALTER TABLE "shipping_zones" ADD CONSTRAINT "shipping_zones_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "shipping_zones_tenant_sort" ON "shipping_zones" USING btree ("tenant_id","sort_order");--> statement-breakpoint
ALTER TABLE "shipping_zones" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "shipping_zones" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY shipping_zones_isolation ON "shipping_zones"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
