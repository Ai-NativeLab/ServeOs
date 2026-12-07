CREATE TYPE "public"."loyalty_currency" AS ENUM('credit', 'points');--> statement-breakpoint
CREATE TYPE "public"."loyalty_entry_type" AS ENUM('issue', 'earn', 'redeem', 'return', 'reverse', 'expire', 'adjust');--> statement-breakpoint
ALTER TYPE "public"."pos_tender_method" ADD VALUE 'store_credit';--> statement-breakpoint
ALTER TYPE "public"."pos_tender_method" ADD VALUE 'points';--> statement-breakpoint
ALTER TYPE "public"."refund_method" ADD VALUE 'points';--> statement-breakpoint
CREATE TABLE "loyalty_claims" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"wallet_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"cashier_user_id" uuid,
	"credit_amount" numeric DEFAULT '0' NOT NULL,
	"points" integer DEFAULT 0 NOT NULL,
	"points_value" numeric DEFAULT '0' NOT NULL,
	"redeemed_order_id" uuid,
	"redeemed_at" timestamp with time zone,
	"released_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "loyalty_ledger" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"wallet_id" uuid NOT NULL,
	"currency" "loyalty_currency" NOT NULL,
	"entry_type" "loyalty_entry_type" NOT NULL,
	"amount" numeric NOT NULL,
	"value_amount" numeric,
	"expires_at" timestamp with time zone,
	"source_entry_id" uuid,
	"order_id" uuid,
	"refund_id" uuid,
	"claim_id" uuid,
	"actor_user_id" uuid,
	"reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "loyalty_programs" (
	"tenant_id" uuid PRIMARY KEY NOT NULL,
	"credit_enabled" boolean DEFAULT false NOT NULL,
	"points_enabled" boolean DEFAULT false NOT NULL,
	"earn_points" integer DEFAULT 1 NOT NULL,
	"earn_per_amount" numeric DEFAULT '10.00' NOT NULL,
	"point_value" numeric DEFAULT '0.10' NOT NULL,
	"min_redeem_points" integer DEFAULT 100 NOT NULL,
	"max_redeem_percent" integer DEFAULT 50 NOT NULL,
	"expiry_months" integer DEFAULT 12 NOT NULL,
	"updated_by_user_id" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "loyalty_wallets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"phone_key" text NOT NULL,
	"phone" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "loyalty_claims" ADD CONSTRAINT "loyalty_claims_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loyalty_claims" ADD CONSTRAINT "loyalty_claims_wallet_id_loyalty_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."loyalty_wallets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loyalty_ledger" ADD CONSTRAINT "loyalty_ledger_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loyalty_ledger" ADD CONSTRAINT "loyalty_ledger_wallet_id_loyalty_wallets_id_fk" FOREIGN KEY ("wallet_id") REFERENCES "public"."loyalty_wallets"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loyalty_programs" ADD CONSTRAINT "loyalty_programs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "loyalty_wallets" ADD CONSTRAINT "loyalty_wallets_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "loyalty_claims_held" ON "loyalty_claims" USING btree ("wallet_id") WHERE "loyalty_claims"."redeemed_at" IS NULL AND "loyalty_claims"."released_at" IS NULL;--> statement-breakpoint
CREATE INDEX "loyalty_ledger_wallet" ON "loyalty_ledger" USING btree ("wallet_id","currency","created_at");--> statement-breakpoint
CREATE INDEX "loyalty_ledger_tenant_created" ON "loyalty_ledger" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "loyalty_ledger_order" ON "loyalty_ledger" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "loyalty_ledger_order_earn" ON "loyalty_ledger" USING btree ("order_id","currency") WHERE "loyalty_ledger"."entry_type" = 'earn';--> statement-breakpoint
CREATE UNIQUE INDEX "loyalty_ledger_order_redeem" ON "loyalty_ledger" USING btree ("order_id","currency") WHERE "loyalty_ledger"."entry_type" = 'redeem';--> statement-breakpoint
CREATE UNIQUE INDEX "loyalty_ledger_refund" ON "loyalty_ledger" USING btree ("refund_id","currency","entry_type") WHERE "loyalty_ledger"."refund_id" IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "loyalty_wallets_tenant_phone" ON "loyalty_wallets" USING btree ("tenant_id","phone_key");--> statement-breakpoint
ALTER TABLE "loyalty_programs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "loyalty_programs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY loyalty_programs_isolation ON "loyalty_programs"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "loyalty_wallets" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "loyalty_wallets" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY loyalty_wallets_isolation ON "loyalty_wallets"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "loyalty_ledger" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "loyalty_ledger" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY loyalty_ledger_isolation ON "loyalty_ledger"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "loyalty_claims" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "loyalty_claims" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY loyalty_claims_isolation ON "loyalty_claims"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
-- Hand-written (not in the drizzle snapshot), like the RLS blocks above.
-- The loyalty ledger is append-only (spec §3): a balance is the sum of its
-- entries, so an edited entry would be a silently rewritten balance. UPDATE is
-- refused outright; corrections are new `adjust` entries. DELETE is left to
-- the tenant/wallet cascade, which is the only path that removes rows.
CREATE FUNCTION loyalty_ledger_append_only() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'loyalty_ledger is append-only';
END
$$;--> statement-breakpoint
CREATE TRIGGER loyalty_ledger_no_update BEFORE UPDATE ON "loyalty_ledger"
  FOR EACH ROW EXECUTE FUNCTION loyalty_ledger_append_only();
