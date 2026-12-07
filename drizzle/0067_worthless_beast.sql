CREATE TYPE "public"."missed_order_reason" AS ENUM('validation_failed', 'refused', 'abandoned');--> statement-breakpoint
CREATE TYPE "public"."missed_order_status" AS ENUM('open', 'converted', 'dismissed', 'followed_up');--> statement-breakpoint
CREATE TABLE "missed_orders" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"branch_id" uuid,
	"customer_name" text,
	"phone" text NOT NULL,
	"phone_key" text NOT NULL,
	"cart" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"form_values" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"reason" "missed_order_reason" NOT NULL,
	"reason_detail" text,
	"source" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "missed_order_status" DEFAULT 'open' NOT NULL,
	"capture_day" date NOT NULL,
	"session_id" text,
	"whatsapp_consent" boolean DEFAULT false NOT NULL,
	"converted_order_id" uuid,
	"converted_at" timestamp with time zone,
	"follow_up_due_at" timestamp with time zone,
	"followed_up_at" timestamp with time zone,
	"follow_up_skip_reason" text,
	"restore_token_hash" text,
	"restore_expires_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "missed_orders" ADD CONSTRAINT "missed_orders_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "missed_orders" ADD CONSTRAINT "missed_orders_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "missed_orders" ADD CONSTRAINT "missed_orders_converted_order_id_orders_id_fk" FOREIGN KEY ("converted_order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "missed_orders_open_per_phone_day" ON "missed_orders" USING btree ("tenant_id","phone_key","capture_day") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "missed_orders_tenant_created" ON "missed_orders" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "missed_orders_follow_up_due" ON "missed_orders" USING btree ("tenant_id","follow_up_due_at") WHERE followed_up_at IS NULL AND follow_up_skip_reason IS NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "missed_orders_restore_token" ON "missed_orders" USING btree ("restore_token_hash");--> statement-breakpoint
ALTER TABLE "missed_orders" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "missed_orders" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY missed_orders_isolation ON "missed_orders"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
