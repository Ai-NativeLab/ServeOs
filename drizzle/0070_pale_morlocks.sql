CREATE TABLE "checkout_phone_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"session_id" text NOT NULL,
	"phone_key" text NOT NULL,
	"code_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"confirmed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "checkout_phone_codes" ADD CONSTRAINT "checkout_phone_codes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "checkout_phone_codes_session_phone" ON "checkout_phone_codes" USING btree ("tenant_id","session_id","phone_key","created_at");--> statement-breakpoint
CREATE INDEX "checkout_phone_codes_created" ON "checkout_phone_codes" USING btree ("created_at");--> statement-breakpoint
ALTER TABLE "checkout_phone_codes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "checkout_phone_codes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY checkout_phone_codes_isolation ON "checkout_phone_codes"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
