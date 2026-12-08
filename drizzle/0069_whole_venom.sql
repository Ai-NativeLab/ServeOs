CREATE TYPE "public"."product_feed_vendor" AS ENUM('meta', 'google', 'tiktok');--> statement-breakpoint
CREATE TABLE "product_feed_chunks" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"vendor" "product_feed_vendor" NOT NULL,
	"generation_id" uuid NOT NULL,
	"seq" integer NOT NULL,
	"body" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "product_feed_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"vendor" "product_feed_vendor" NOT NULL,
	"generation_id" uuid,
	"previous_generation_id" uuid,
	"catalog_version" bigint DEFAULT 0 NOT NULL,
	"generated_at" timestamp with time zone,
	"item_count" integer DEFAULT 0 NOT NULL,
	"skipped_count" integer DEFAULT 0 NOT NULL,
	"skipped" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"lease_until" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "product_feed_settings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"feed_key" text NOT NULL,
	"meta_enabled" boolean DEFAULT false NOT NULL,
	"google_enabled" boolean DEFAULT false NOT NULL,
	"tiktok_enabled" boolean DEFAULT false NOT NULL,
	"key_rotated_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "product_feed_chunks" ADD CONSTRAINT "product_feed_chunks_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_feed_runs" ADD CONSTRAINT "product_feed_runs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "product_feed_settings" ADD CONSTRAINT "product_feed_settings_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "product_feed_chunks_generation_seq" ON "product_feed_chunks" USING btree ("generation_id","seq");--> statement-breakpoint
CREATE INDEX "product_feed_chunks_tenant_vendor" ON "product_feed_chunks" USING btree ("tenant_id","vendor","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "product_feed_runs_tenant_vendor" ON "product_feed_runs" USING btree ("tenant_id","vendor");--> statement-breakpoint
CREATE UNIQUE INDEX "product_feed_settings_tenant" ON "product_feed_settings" USING btree ("tenant_id");--> statement-breakpoint
ALTER TABLE "product_feed_settings" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product_feed_settings" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY product_feed_settings_isolation ON "product_feed_settings"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "product_feed_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product_feed_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY product_feed_runs_isolation ON "product_feed_runs"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "product_feed_chunks" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product_feed_chunks" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY product_feed_chunks_isolation ON "product_feed_chunks"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
