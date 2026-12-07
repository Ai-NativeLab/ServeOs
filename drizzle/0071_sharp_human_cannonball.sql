CREATE TYPE "public"."funnel_event" AS ENUM('visit', 'product_view', 'add_to_cart', 'checkout_start', 'order_placed', 'order_completed');--> statement-breakpoint
CREATE TABLE "funnel_daily" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"day" date NOT NULL,
	"visits" integer DEFAULT 0 NOT NULL,
	"view_sessions" integer DEFAULT 0 NOT NULL,
	"cart_sessions" integer DEFAULT 0 NOT NULL,
	"checkout_sessions" integer DEFAULT 0 NOT NULL,
	"order_sessions" integer DEFAULT 0 NOT NULL,
	"product_views" integer DEFAULT 0 NOT NULL,
	"add_to_carts" integer DEFAULT 0 NOT NULL,
	"checkout_starts" integer DEFAULT 0 NOT NULL,
	"orders_placed" integer DEFAULT 0 NOT NULL,
	"orders_completed" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "funnel_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"occurred_at" timestamp with time zone DEFAULT now() NOT NULL,
	"event" "funnel_event" NOT NULL,
	"visitor_id" uuid,
	"session_id" uuid,
	"product_id" uuid,
	"order_id" uuid,
	"source" text,
	"campaign" text
);
--> statement-breakpoint
CREATE TABLE "funnel_product_daily" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"day" date NOT NULL,
	"product_id" uuid NOT NULL,
	"views" integer DEFAULT 0 NOT NULL,
	"add_to_carts" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
CREATE TABLE "funnel_rollup_state" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"rolled_through" date NOT NULL
);
--> statement-breakpoint
CREATE TABLE "funnel_source_daily" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"day" date NOT NULL,
	"source" text NOT NULL,
	"campaign" text DEFAULT '' NOT NULL,
	"visits" integer DEFAULT 0 NOT NULL
);
--> statement-breakpoint
ALTER TABLE "funnel_daily" ADD CONSTRAINT "funnel_daily_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "funnel_events" ADD CONSTRAINT "funnel_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "funnel_product_daily" ADD CONSTRAINT "funnel_product_daily_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "funnel_rollup_state" ADD CONSTRAINT "funnel_rollup_state_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "funnel_source_daily" ADD CONSTRAINT "funnel_source_daily_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "funnel_daily_tenant_day" ON "funnel_daily" USING btree ("tenant_id","day");--> statement-breakpoint
CREATE INDEX "funnel_events_tenant_time" ON "funnel_events" USING btree ("tenant_id","occurred_at");--> statement-breakpoint
CREATE INDEX "funnel_events_tenant_visitor_time" ON "funnel_events" USING btree ("tenant_id","visitor_id","occurred_at");--> statement-breakpoint
CREATE UNIQUE INDEX "funnel_product_daily_key" ON "funnel_product_daily" USING btree ("tenant_id","day","product_id");--> statement-breakpoint
CREATE UNIQUE INDEX "funnel_source_daily_key" ON "funnel_source_daily" USING btree ("tenant_id","day","source","campaign");--> statement-breakpoint
ALTER TABLE "funnel_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "funnel_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY funnel_events_isolation ON "funnel_events"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "funnel_daily" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "funnel_daily" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY funnel_daily_isolation ON "funnel_daily"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "funnel_source_daily" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "funnel_source_daily" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY funnel_source_daily_isolation ON "funnel_source_daily"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "funnel_product_daily" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "funnel_product_daily" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY funnel_product_daily_isolation ON "funnel_product_daily"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "funnel_rollup_state" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "funnel_rollup_state" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY funnel_rollup_state_isolation ON "funnel_rollup_state"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
