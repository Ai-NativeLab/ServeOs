CREATE TYPE "public"."marketing_channel" AS ENUM('email', 'whatsapp');--> statement-breakpoint
CREATE TYPE "public"."marketing_consent_status" AS ENUM('granted', 'withdrawn');--> statement-breakpoint
CREATE TABLE "marketing_consents" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"channel" "marketing_channel" NOT NULL,
	"address" text NOT NULL,
	"phone" text NOT NULL,
	"customer_id" uuid,
	"order_id" uuid,
	"status" "marketing_consent_status" DEFAULT 'granted' NOT NULL,
	"wording" text NOT NULL,
	"locale" text NOT NULL,
	"source" text NOT NULL,
	"granted_at" timestamp with time zone DEFAULT now() NOT NULL,
	"withdrawn_at" timestamp with time zone,
	"withdrawn_via" text,
	"unsubscribe_token" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "marketing_consents" ADD CONSTRAINT "marketing_consents_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "marketing_consents_tenant_channel_address" ON "marketing_consents" USING btree ("tenant_id","channel","address");--> statement-breakpoint
CREATE UNIQUE INDEX "marketing_consents_unsubscribe_token" ON "marketing_consents" USING btree ("unsubscribe_token");--> statement-breakpoint
CREATE INDEX "marketing_consents_tenant_phone" ON "marketing_consents" USING btree ("tenant_id","phone");--> statement-breakpoint
ALTER TABLE "marketing_consents" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "marketing_consents" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY marketing_consents_isolation ON "marketing_consents"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
