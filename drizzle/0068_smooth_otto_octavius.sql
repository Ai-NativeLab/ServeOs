CREATE TABLE "missed_order_restore_links" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"missed_order_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "platform_rate_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"key_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "missed_orders_open_per_phone_day";--> statement-breakpoint
DROP INDEX "missed_orders_restore_token";--> statement-breakpoint
ALTER TABLE "missed_orders" ALTER COLUMN "phone" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "missed_orders" ALTER COLUMN "phone_key" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "missed_orders" ADD COLUMN "customer_id" uuid;--> statement-breakpoint
ALTER TABLE "missed_orders" ADD COLUMN "consent_session_id" text;--> statement-breakpoint
ALTER TABLE "missed_order_restore_links" ADD CONSTRAINT "missed_order_restore_links_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "missed_order_restore_links" ADD CONSTRAINT "missed_order_restore_links_missed_order_id_missed_orders_id_fk" FOREIGN KEY ("missed_order_id") REFERENCES "public"."missed_orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "missed_order_restore_links_token" ON "missed_order_restore_links" USING btree ("token_hash");--> statement-breakpoint
CREATE INDEX "missed_order_restore_links_record" ON "missed_order_restore_links" USING btree ("tenant_id","missed_order_id");--> statement-breakpoint
CREATE INDEX "platform_rate_events_kind_key_created" ON "platform_rate_events" USING btree ("kind","key_hash","created_at");--> statement-breakpoint
ALTER TABLE "missed_orders" ADD CONSTRAINT "missed_orders_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "missed_orders_open_per_session" ON "missed_orders" USING btree ("tenant_id","phone_key","capture_day","session_id") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "missed_orders_phone_day" ON "missed_orders" USING btree ("tenant_id","phone_key","capture_day");--> statement-breakpoint
ALTER TABLE "missed_orders" DROP COLUMN "restore_token_hash";--> statement-breakpoint
ALTER TABLE "missed_orders" DROP COLUMN "restore_expires_at";--> statement-breakpoint
ALTER TABLE "missed_order_restore_links" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "missed_order_restore_links" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY missed_order_restore_links_isolation ON "missed_order_restore_links"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
