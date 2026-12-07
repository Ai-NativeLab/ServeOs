CREATE TABLE "payment_method_rules" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"method" "payment_method" NOT NULL,
	"kind" text NOT NULL,
	"value_type" text NOT NULL,
	"value" numeric NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"updated_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "payment_method_rules_kind" CHECK ("payment_method_rules"."kind" in ('fee','discount')),
	CONSTRAINT "payment_method_rules_value_type" CHECK ("payment_method_rules"."value_type" in ('fixed','percent')),
	CONSTRAINT "payment_method_rules_value" CHECK ("payment_method_rules"."value" > 0 and ("payment_method_rules"."value_type" = 'fixed' or "payment_method_rules"."value" < 100))
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "payment_method_discount" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "payment_method_fee" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "payment_method_rules" ADD CONSTRAINT "payment_method_rules_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_method_rules" ADD CONSTRAINT "payment_method_rules_updated_by_user_id_users_id_fk" FOREIGN KEY ("updated_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "payment_method_rules_tenant_method" ON "payment_method_rules" USING btree ("tenant_id","method");--> statement-breakpoint
ALTER TABLE "payment_method_rules" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_method_rules" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY payment_method_rules_isolation ON "payment_method_rules"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
