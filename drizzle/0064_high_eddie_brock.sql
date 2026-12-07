CREATE TYPE "public"."back_in_stock_status" AS ENUM('open', 'notified', 'cancelled');--> statement-breakpoint
CREATE TABLE "back_in_stock_optouts" (
	"tenant_id" uuid NOT NULL,
	"email_hash" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "back_in_stock_optouts_tenant_id_email_hash_pk" PRIMARY KEY("tenant_id","email_hash")
);
--> statement-breakpoint
CREATE TABLE "back_in_stock_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"product_id" uuid NOT NULL,
	"email" text NOT NULL,
	"customer_id" uuid,
	"locale" text DEFAULT 'en' NOT NULL,
	"status" "back_in_stock_status" DEFAULT 'open' NOT NULL,
	"unsubscribe_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"notified_at" timestamp with time zone,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "back_in_stock_optouts" ADD CONSTRAINT "back_in_stock_optouts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "back_in_stock_requests" ADD CONSTRAINT "back_in_stock_requests_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "back_in_stock_requests" ADD CONSTRAINT "back_in_stock_requests_product_id_products_id_fk" FOREIGN KEY ("product_id") REFERENCES "public"."products"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "back_in_stock_open_unique" ON "back_in_stock_requests" USING btree ("tenant_id","product_id","email") WHERE status = 'open';--> statement-breakpoint
CREATE INDEX "back_in_stock_status_product" ON "back_in_stock_requests" USING btree ("tenant_id","status","product_id");--> statement-breakpoint
CREATE INDEX "back_in_stock_email" ON "back_in_stock_requests" USING btree ("tenant_id","email","status");--> statement-breakpoint
ALTER TABLE "back_in_stock_requests" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "back_in_stock_requests" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY back_in_stock_requests_isolation ON "back_in_stock_requests"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "back_in_stock_optouts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "back_in_stock_optouts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY back_in_stock_optouts_isolation ON "back_in_stock_optouts"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
