CREATE TABLE "delivery_governorates" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"code" text,
	"name_en" text NOT NULL,
	"name_ar" text NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "delivery_areas" ADD COLUMN "governorate_id" uuid;--> statement-breakpoint
ALTER TABLE "delivery_governorates" ADD CONSTRAINT "delivery_governorates_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "delivery_governorates_tenant_code" ON "delivery_governorates" USING btree ("tenant_id","code") WHERE code IS NOT NULL;--> statement-breakpoint
ALTER TABLE "delivery_areas" ADD CONSTRAINT "delivery_areas_governorate_id_delivery_governorates_id_fk" FOREIGN KEY ("governorate_id") REFERENCES "public"."delivery_governorates"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "delivery_areas_governorate" ON "delivery_areas" USING btree ("governorate_id");--> statement-breakpoint
ALTER TABLE "delivery_governorates" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "delivery_governorates" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY delivery_governorates_isolation ON "delivery_governorates"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
