CREATE TYPE "public"."tracking_purchase_trigger" AS ENUM('placed', 'completed');--> statement-breakpoint
CREATE TABLE "tracking_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"meta_pixel_id" text,
	"meta_capi_token_cipher" text,
	"meta_test_event_code" text,
	"tiktok_pixel_id" text,
	"tiktok_events_token_cipher" text,
	"snap_pixel_id" text,
	"ga4_measurement_id" text,
	"gtm_container_id" text,
	"purchase_trigger" "tracking_purchase_trigger" DEFAULT 'placed' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "tracking_settings" ADD CONSTRAINT "tracking_settings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_settings_tenant" ON "tracking_settings" USING btree ("tenant_id");--> statement-breakpoint
ALTER TABLE "tracking_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tracking_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tracking_settings_isolation ON "tracking_settings"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
