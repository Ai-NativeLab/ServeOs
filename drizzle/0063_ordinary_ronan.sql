CREATE TABLE "checkout_fields" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"key" text NOT NULL,
	"label_en" text,
	"label_ar" text,
	"placeholder_en" text,
	"placeholder_ar" text,
	"required" boolean DEFAULT false NOT NULL,
	"active" boolean DEFAULT false NOT NULL,
	"position" integer DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "checkout_fields" ADD CONSTRAINT "checkout_fields_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "checkout_fields_tenant_key" ON "checkout_fields" USING btree ("tenant_id","key");--> statement-breakpoint
ALTER TABLE "checkout_fields" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "checkout_fields" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY checkout_fields_isolation ON "checkout_fields"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
