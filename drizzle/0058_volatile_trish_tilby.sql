CREATE TABLE "payment_proof_uploads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"path" text NOT NULL,
	"content_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"ip" text,
	"order_id" uuid,
	"attached_at" timestamp with time zone,
	"replaced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "payment_proof_path" text;--> statement-breakpoint
ALTER TABLE "tenant_offline_methods" ADD COLUMN "bank_name" text;--> statement-breakpoint
ALTER TABLE "tenant_offline_methods" ADD COLUMN "account_holder" text;--> statement-breakpoint
ALTER TABLE "payment_proof_uploads" ADD CONSTRAINT "payment_proof_uploads_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "payment_proof_uploads" ADD CONSTRAINT "payment_proof_uploads_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "payment_proof_uploads_tenant_created" ON "payment_proof_uploads" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE INDEX "payment_proof_uploads_order" ON "payment_proof_uploads" USING btree ("order_id");--> statement-breakpoint
ALTER TABLE "payment_proof_uploads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "payment_proof_uploads" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY payment_proof_uploads_isolation ON "payment_proof_uploads"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
