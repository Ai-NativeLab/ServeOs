CREATE TABLE "promotion_claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"promotion_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"cashier_user_id" uuid,
	"expires_at" timestamp with time zone NOT NULL,
	"redeemed_order_id" uuid,
	"redeemed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "order_promotions" ADD COLUMN "released_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "promotions" ADD COLUMN "cashier_may_apply" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "promotion_claims" ADD CONSTRAINT "promotion_claims_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promotion_claims" ADD CONSTRAINT "promotion_claims_promotion_id_promotions_id_fk" FOREIGN KEY ("promotion_id") REFERENCES "public"."promotions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "promotion_claims" ADD CONSTRAINT "promotion_claims_redeemed_order_id_orders_id_fk" FOREIGN KEY ("redeemed_order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "promotion_claims_held" ON "promotion_claims" USING btree ("promotion_id","expires_at") WHERE "promotion_claims"."redeemed_at" IS NULL;--> statement-breakpoint
CREATE INDEX "order_item_promotions_item" ON "order_item_promotions" USING btree ("order_item_id");--> statement-breakpoint
ALTER TABLE "promotion_claims" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "promotion_claims" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY promotion_claims_isolation ON "promotion_claims"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
