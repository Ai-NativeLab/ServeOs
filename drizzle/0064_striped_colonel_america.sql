CREATE TABLE "deposit_policies" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"enabled" boolean DEFAULT false NOT NULL,
	"percent" integer NOT NULL,
	"min_order_total" numeric,
	"applies_to_pickup" boolean DEFAULT true NOT NULL,
	"applies_to_delivery" boolean DEFAULT true NOT NULL,
	"updated_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "deposit_policies_percent_range" CHECK ("deposit_policies"."percent" between 1 and 99),
	CONSTRAINT "deposit_policies_min_total_nonneg" CHECK ("deposit_policies"."min_order_total" is null or "deposit_policies"."min_order_total" >= 0)
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "deposit_amount" numeric;--> statement-breakpoint
ALTER TABLE "deposit_policies" ADD CONSTRAINT "deposit_policies_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "deposit_policies" ADD CONSTRAINT "deposit_policies_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "deposit_policies_tenant" ON "deposit_policies" USING btree ("tenant_id");--> statement-breakpoint
ALTER TABLE "deposit_policies" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "deposit_policies" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY deposit_policies_isolation ON "deposit_policies"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
