CREATE TYPE "public"."zatca_delivery_fee_vat" AS ENUM('standard_inclusive', 'not_decided');--> statement-breakpoint
CREATE TABLE "zatca_owner_alerts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"cause" text NOT NULL,
	"day" date NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "zatca_egs_units" ADD COLUMN "location" text;--> statement-breakpoint
ALTER TABLE "zatca_egs_units" ADD COLUMN "industry" text;--> statement-breakpoint
ALTER TABLE "zatca_egs_units" ADD COLUMN "compliance_report_json" jsonb;--> statement-breakpoint
ALTER TABLE "zatca_submissions" ADD COLUMN "problem_code" text;--> statement-breakpoint
ALTER TABLE "zatca_submissions" ADD COLUMN "deferrals" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "zatca_tenant_config" ADD COLUMN "delivery_fee_vat" "zatca_delivery_fee_vat" DEFAULT 'standard_inclusive' NOT NULL;--> statement-breakpoint
ALTER TABLE "zatca_owner_alerts" ADD CONSTRAINT "zatca_owner_alerts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "zatca_owner_alerts_cause_day" ON "zatca_owner_alerts" USING btree ("tenant_id","cause","day");--> statement-breakpoint
ALTER TABLE "zatca_submissions" ADD CONSTRAINT "zatca_submissions_supersedes_id_zatca_submissions_id_fk" FOREIGN KEY ("supersedes_id") REFERENCES "public"."zatca_submissions"("id") ON DELETE restrict ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "zatca_owner_alerts" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "zatca_owner_alerts" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY zatca_owner_alerts_isolation ON "zatca_owner_alerts"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);