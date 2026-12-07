CREATE TYPE "public"."courier_code" AS ENUM('fake', 'bosta', 'jnt');--> statement-breakpoint
CREATE TABLE "courier_accounts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"courier" "courier_code" NOT NULL,
	"environment" text DEFAULT 'production' NOT NULL,
	"credentials_ciphertext" text NOT NULL,
	"credentials_hint" text NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"endpoint_key" text NOT NULL,
	"last_tested_at" timestamp with time zone,
	"last_test_ok" boolean,
	"connected_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "courier_webhook_endpoints" (
	"endpoint_key" text PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"courier" "courier_code" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "courier_accounts" ADD CONSTRAINT "courier_accounts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "courier_webhook_endpoints" ADD CONSTRAINT "courier_webhook_endpoints_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "courier_accounts_tenant_courier" ON "courier_accounts" USING btree ("tenant_id","courier");--> statement-breakpoint
CREATE UNIQUE INDEX "courier_accounts_endpoint_key" ON "courier_accounts" USING btree ("endpoint_key");--> statement-breakpoint
ALTER TABLE "courier_accounts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "courier_accounts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY courier_accounts_isolation ON "courier_accounts"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
