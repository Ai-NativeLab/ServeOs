ALTER TYPE "public"."payment_method" ADD VALUE 'card';--> statement-breakpoint
ALTER TYPE "public"."payment_method" ADD VALUE 'wallet';--> statement-breakpoint
ALTER TYPE "public"."pos_tender_method" ADD VALUE 'wallet';--> statement-breakpoint
ALTER TYPE "public"."refund_method" ADD VALUE 'wallet';--> statement-breakpoint
CREATE TABLE "gateway_refund_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"client_refund_id" text NOT NULL,
	"kind" text NOT NULL,
	"provider" text NOT NULL,
	"amount" numeric NOT NULL,
	"amount_minor" integer NOT NULL,
	"status" text DEFAULT 'requested' NOT NULL,
	"processor_txn_id" text,
	"refund_id" uuid,
	"failure_reason" text,
	"requested_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"method" text NOT NULL,
	"amount" numeric NOT NULL,
	"amount_minor" integer NOT NULL,
	"currency" text NOT NULL,
	"gateway_order_id" text,
	"intention_id" text,
	"payer_email" text NOT NULL,
	"status" text DEFAULT 'created' NOT NULL,
	"processor_txn_id" text,
	"failure_reason" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_gateway_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"provider" text NOT NULL,
	"merchant_account_id" text NOT NULL,
	"tenant_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_gateway_configs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"mode" text NOT NULL,
	"merchant_account_id" text NOT NULL,
	"public_key" text NOT NULL,
	"card_integration_id" text,
	"wallet_integration_id" text,
	"credentials_ciphertext" text NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"payment_window_minutes" integer DEFAULT 30 NOT NULL,
	"last_tested_at" timestamp with time zone,
	"last_test_ok" boolean,
	"connected_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "payment_gateway_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"event_key" text NOT NULL,
	"processor_txn_id" text,
	"gateway_order_id" text,
	"order_id" uuid,
	"kind" text NOT NULL,
	"signature_valid" boolean NOT NULL,
	"outcome" text,
	"raw_payload" jsonb NOT NULL,
	"processed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "order_payments" ALTER COLUMN "taken_by_user_id" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "payment_due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "order_payments" ADD COLUMN "gateway_provider" text;--> statement-breakpoint
ALTER TABLE "order_payments" ADD COLUMN "processor_txn_id" text;--> statement-breakpoint
ALTER TABLE "order_payments" ADD COLUMN "status" text;--> statement-breakpoint
ALTER TABLE "order_payments" ADD COLUMN "processor_meta" jsonb;--> statement-breakpoint
ALTER TABLE "refund_payments" ADD COLUMN "gateway_provider" text;--> statement-breakpoint
ALTER TABLE "refund_payments" ADD COLUMN "processor_txn_id" text;--> statement-breakpoint
ALTER TABLE "gateway_refund_attempts" ADD CONSTRAINT "gateway_refund_attempts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateway_refund_attempts" ADD CONSTRAINT "gateway_refund_attempts_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "gateway_refund_attempts" ADD CONSTRAINT "gateway_refund_attempts_requested_by_user_id_users_id_fk" FOREIGN KEY ("requested_by_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_attempts" ADD CONSTRAINT "payment_attempts_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_gateway_accounts" ADD CONSTRAINT "payment_gateway_accounts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_gateway_configs" ADD CONSTRAINT "payment_gateway_configs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_gateway_configs" ADD CONSTRAINT "payment_gateway_configs_connected_by_user_id_users_id_fk" FOREIGN KEY ("connected_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_gateway_events" ADD CONSTRAINT "payment_gateway_events_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "gateway_refund_attempts_order_client" ON "gateway_refund_attempts" USING btree ("order_id","client_refund_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_attempts_provider_gateway_order" ON "payment_attempts" USING btree ("provider","gateway_order_id");--> statement-breakpoint
CREATE INDEX "payment_attempts_order" ON "payment_attempts" USING btree ("order_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_gateway_accounts_provider_account" ON "payment_gateway_accounts" USING btree ("provider","merchant_account_id");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_gateway_accounts_tenant_provider" ON "payment_gateway_accounts" USING btree ("tenant_id","provider");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_gateway_configs_tenant_provider" ON "payment_gateway_configs" USING btree ("tenant_id","provider");--> statement-breakpoint
CREATE UNIQUE INDEX "payment_gateway_events_key" ON "payment_gateway_events" USING btree ("tenant_id","provider","event_key");--> statement-breakpoint
CREATE INDEX "payment_gateway_events_order" ON "payment_gateway_events" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "payment_gateway_events_tenant_created" ON "payment_gateway_events" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "orders_payment_due" ON "orders" USING btree ("payment_due_at") WHERE payment_due_at IS NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "order_payments_processor_txn" ON "order_payments" USING btree ("gateway_provider","processor_txn_id") WHERE processor_txn_id IS NOT NULL;--> statement-breakpoint
-- Hand-appended RLS (see 0019): the four tenant-scoped gateway tables are
-- isolated per tenant and fail closed without app.tenant_id.
-- payment_gateway_accounts is deliberately NOT here: it is control-plane
-- routing for webhooks (like whatsapp_accounts) and holds no secret.
ALTER TABLE "payment_gateway_configs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_gateway_configs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY payment_gateway_configs_isolation ON "payment_gateway_configs"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "payment_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_attempts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY payment_attempts_isolation ON "payment_attempts"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "payment_gateway_events" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_gateway_events" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY payment_gateway_events_isolation ON "payment_gateway_events"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "gateway_refund_attempts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "gateway_refund_attempts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY gateway_refund_attempts_isolation ON "gateway_refund_attempts"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
