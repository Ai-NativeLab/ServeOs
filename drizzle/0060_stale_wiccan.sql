CREATE TABLE "customer_rate_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"ip" text,
	"target_hash" text,
	"customer_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "customer_tokens_tenant_purpose_created";--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "phone_confirmed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customer_rate_events" ADD CONSTRAINT "customer_rate_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_rate_events" ADD CONSTRAINT "customer_rate_events_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customer_rate_events_target" ON "customer_rate_events" USING btree ("tenant_id","kind","target_hash","created_at");--> statement-breakpoint
CREATE INDEX "customer_rate_events_ip" ON "customer_rate_events" USING btree ("tenant_id","kind","ip","created_at");--> statement-breakpoint
CREATE INDEX "customer_rate_events_customer" ON "customer_rate_events" USING btree ("customer_id","kind","created_at");--> statement-breakpoint
ALTER TABLE "customer_tokens" DROP COLUMN "request_ip";--> statement-breakpoint
ALTER TABLE "customers" DROP COLUMN "phone_verified_via";--> statement-breakpoint
ALTER TABLE "customer_rate_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "customer_rate_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY customer_rate_events_isolation ON "customer_rate_events"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
