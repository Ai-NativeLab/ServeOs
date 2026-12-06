CREATE TYPE "public"."zatca_activation_status" AS ENUM('not_configured', 'pending', 'active', 'suspended');--> statement-breakpoint
CREATE TYPE "public"."zatca_document_kind" AS ENUM('simplified_invoice', 'simplified_credit_note', 'standard_invoice', 'standard_credit_note');--> statement-breakpoint
CREATE TYPE "public"."zatca_egs_status" AS ENUM('draft', 'csr_generated', 'compliance_csid', 'compliance_failed', 'compliance_passed', 'active', 'suspended', 'retired');--> statement-breakpoint
CREATE TYPE "public"."zatca_environment" AS ENUM('sandbox', 'simulation', 'production');--> statement-breakpoint
CREATE TYPE "public"."zatca_signing_location" AS ENUM('server', 'device');--> statement-breakpoint
CREATE TYPE "public"."zatca_submission_status" AS ENUM('pending', 'reported', 'cleared', 'rejected', 'failed');--> statement-breakpoint
CREATE TABLE "zatca_egs_units" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"branch_id" uuid,
	"pos_device_id" uuid,
	"egs_serial" text NOT NULL,
	"invoice_types" text DEFAULT '0100' NOT NULL,
	"signing_location" "zatca_signing_location" DEFAULT 'server' NOT NULL,
	"status" "zatca_egs_status" DEFAULT 'draft' NOT NULL,
	"csr_pem" text,
	"private_key_ref" text,
	"compliance_request_id" text,
	"compliance_certificate" text,
	"compliance_secret_ref" text,
	"production_certificate" text,
	"production_secret_ref" text,
	"certificate_not_after" timestamp with time zone,
	"last_icv" bigint DEFAULT 0 NOT NULL,
	"last_invoice_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "zatca_egs_units_chain_head" CHECK ((last_icv = 0) = (last_invoice_hash is null) and last_icv >= 0)
);
--> statement-breakpoint
CREATE TABLE "zatca_submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"kind" "zatca_document_kind" NOT NULL,
	"order_id" uuid,
	"refund_id" uuid,
	"status" "zatca_submission_status" DEFAULT 'pending' NOT NULL,
	"has_warnings" boolean DEFAULT false NOT NULL,
	"egs_unit_id" uuid,
	"invoice_number" text,
	"uuid" text,
	"icv" bigint,
	"previous_invoice_hash" text,
	"invoice_hash" text,
	"signed_xml" text,
	"qr_payload" text,
	"cleared_xml" text,
	"supersedes_id" uuid,
	"buyer_json" jsonb,
	"response_json" jsonb,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"issued_at" timestamp with time zone,
	"submitted_at" timestamp with time zone,
	"accepted_at" timestamp with time zone,
	"late_notified_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "zatca_submissions_parent_xor" CHECK ((kind in ('simplified_invoice','standard_invoice') and order_id is not null and refund_id is null) or (kind in ('simplified_credit_note','standard_credit_note') and refund_id is not null and order_id is null)),
	CONSTRAINT "zatca_submissions_signed_together" CHECK ((uuid is null and icv is null and invoice_hash is null and signed_xml is null and egs_unit_id is null) or (uuid is not null and icv is not null and invoice_hash is not null and signed_xml is not null and egs_unit_id is not null and previous_invoice_hash is not null and invoice_number is not null))
);
--> statement-breakpoint
CREATE TABLE "zatca_tenant_config" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"vat_number" text NOT NULL,
	"seller_name_ar" text NOT NULL,
	"seller_name_en" text,
	"seller_id_scheme" text DEFAULT 'CRN' NOT NULL,
	"seller_id" text NOT NULL,
	"address_json" jsonb NOT NULL,
	"environment" "zatca_environment" DEFAULT 'sandbox' NOT NULL,
	"activation_status" "zatca_activation_status" DEFAULT 'not_configured' NOT NULL,
	"default_egs_unit_id" uuid,
	"activated_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "zatca_egs_units" ADD CONSTRAINT "zatca_egs_units_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zatca_egs_units" ADD CONSTRAINT "zatca_egs_units_branch_id_branches_id_fk" FOREIGN KEY ("branch_id") REFERENCES "public"."branches"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zatca_egs_units" ADD CONSTRAINT "zatca_egs_units_pos_device_id_pos_devices_id_fk" FOREIGN KEY ("pos_device_id") REFERENCES "public"."pos_devices"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zatca_submissions" ADD CONSTRAINT "zatca_submissions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zatca_submissions" ADD CONSTRAINT "zatca_submissions_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zatca_submissions" ADD CONSTRAINT "zatca_submissions_refund_id_refunds_id_fk" FOREIGN KEY ("refund_id") REFERENCES "public"."refunds"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zatca_submissions" ADD CONSTRAINT "zatca_submissions_egs_unit_id_zatca_egs_units_id_fk" FOREIGN KEY ("egs_unit_id") REFERENCES "public"."zatca_egs_units"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zatca_tenant_config" ADD CONSTRAINT "zatca_tenant_config_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zatca_tenant_config" ADD CONSTRAINT "zatca_tenant_config_default_egs_unit_id_zatca_egs_units_id_fk" FOREIGN KEY ("default_egs_unit_id") REFERENCES "public"."zatca_egs_units"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "zatca_egs_units_tenant" ON "zatca_egs_units" USING btree ("tenant_id");--> statement-breakpoint
CREATE UNIQUE INDEX "zatca_egs_units_device" ON "zatca_egs_units" USING btree ("tenant_id","pos_device_id") WHERE "zatca_egs_units"."pos_device_id" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "zatca_egs_units_branch" ON "zatca_egs_units" USING btree ("tenant_id","branch_id") WHERE "zatca_egs_units"."branch_id" is not null and "zatca_egs_units"."pos_device_id" is null;--> statement-breakpoint
CREATE INDEX "zatca_submissions_claim" ON "zatca_submissions" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE UNIQUE INDEX "zatca_submissions_order_original" ON "zatca_submissions" USING btree ("tenant_id","kind","order_id") WHERE "zatca_submissions"."order_id" is not null and "zatca_submissions"."supersedes_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "zatca_submissions_refund_original" ON "zatca_submissions" USING btree ("tenant_id","kind","refund_id") WHERE "zatca_submissions"."refund_id" is not null and "zatca_submissions"."supersedes_id" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "zatca_submissions_order_live" ON "zatca_submissions" USING btree ("tenant_id","kind","order_id") WHERE "zatca_submissions"."order_id" is not null and "zatca_submissions"."status" <> 'rejected';--> statement-breakpoint
CREATE UNIQUE INDEX "zatca_submissions_refund_live" ON "zatca_submissions" USING btree ("tenant_id","kind","refund_id") WHERE "zatca_submissions"."refund_id" is not null and "zatca_submissions"."status" <> 'rejected';--> statement-breakpoint
CREATE INDEX "zatca_submissions_order_lookup" ON "zatca_submissions" USING btree ("tenant_id","order_id");--> statement-breakpoint
CREATE INDEX "zatca_submissions_refund_lookup" ON "zatca_submissions" USING btree ("tenant_id","refund_id");--> statement-breakpoint
CREATE INDEX "zatca_submissions_tenant_created" ON "zatca_submissions" USING btree ("tenant_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "zatca_submissions_uuid" ON "zatca_submissions" USING btree ("tenant_id","uuid") WHERE "zatca_submissions"."uuid" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "zatca_submissions_unit_icv" ON "zatca_submissions" USING btree ("egs_unit_id","icv") WHERE "zatca_submissions"."icv" is not null;--> statement-breakpoint
CREATE UNIQUE INDEX "zatca_tenant_config_tenant" ON "zatca_tenant_config" USING btree ("tenant_id");--> statement-breakpoint
ALTER TABLE "zatca_egs_units" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "zatca_egs_units" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY zatca_egs_units_isolation ON "zatca_egs_units"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "zatca_submissions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "zatca_submissions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY zatca_submissions_isolation ON "zatca_submissions"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "zatca_tenant_config" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "zatca_tenant_config" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY zatca_tenant_config_isolation ON "zatca_tenant_config"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);