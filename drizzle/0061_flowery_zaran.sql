CREATE TABLE "custom_domains" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"hostname" text NOT NULL,
	"role" text NOT NULL,
	"apex_name" text NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"verification" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"dns_records" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"last_error" text,
	"last_checked_at" timestamp with time zone,
	"verified_at" timestamp with time zone,
	"live_at" timestamp with time zone,
	"misconfigured_since" timestamp with time zone,
	"alerted_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "custom_domains_role" CHECK (role IN ('primary', 'redirect')),
	CONSTRAINT "custom_domains_status" CHECK (status IN ('pending', 'verified', 'certificate_issued', 'misconfigured', 'disabled')),
	CONSTRAINT "custom_domains_hostname_lower" CHECK (hostname = lower(hostname))
);
--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "custom_domain_alias" text;--> statement-breakpoint
ALTER TABLE "tenants" ADD COLUMN "custom_domain_live" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "custom_domains" ADD CONSTRAINT "custom_domains_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "custom_domains_hostname" ON "custom_domains" USING btree ("hostname");--> statement-breakpoint
CREATE UNIQUE INDEX "custom_domains_one_primary" ON "custom_domains" USING btree ("tenant_id") WHERE role = 'primary';--> statement-breakpoint
CREATE INDEX "custom_domains_tenant" ON "custom_domains" USING btree ("tenant_id");--> statement-breakpoint
ALTER TABLE "tenants" ADD CONSTRAINT "tenants_custom_domain_alias_unique" UNIQUE("custom_domain_alias");--> statement-breakpoint
ALTER TABLE "custom_domains" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "custom_domains" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY custom_domains_isolation ON "custom_domains"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
