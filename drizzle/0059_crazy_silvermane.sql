CREATE TYPE "public"."customer_token_purpose" AS ENUM('password_reset', 'email_verification');--> statement-breakpoint
CREATE TABLE "customer_otp_codes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"channel" text NOT NULL,
	"destination" text NOT NULL,
	"code_hash" text NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "customer_tokens" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"customer_id" uuid NOT NULL,
	"purpose" "customer_token_purpose" NOT NULL,
	"token_hash" text NOT NULL,
	"request_ip" text,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "email_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "phone_verified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "customers" ADD COLUMN "phone_verified_via" text;--> statement-breakpoint
ALTER TABLE "customer_otp_codes" ADD CONSTRAINT "customer_otp_codes_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_otp_codes" ADD CONSTRAINT "customer_otp_codes_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_tokens" ADD CONSTRAINT "customer_tokens_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "customer_tokens" ADD CONSTRAINT "customer_tokens_customer_id_customers_id_fk" FOREIGN KEY ("customer_id") REFERENCES "public"."customers"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "customer_otp_codes_customer_created" ON "customer_otp_codes" USING btree ("customer_id","created_at");--> statement-breakpoint
CREATE INDEX "customer_tokens_customer_purpose_created" ON "customer_tokens" USING btree ("customer_id","purpose","created_at");--> statement-breakpoint
CREATE INDEX "customer_tokens_tenant_purpose_created" ON "customer_tokens" USING btree ("tenant_id","purpose","created_at");--> statement-breakpoint
ALTER TABLE "customer_tokens" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "customer_tokens" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY customer_tokens_isolation ON "customer_tokens"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "customer_otp_codes" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "customer_otp_codes" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY customer_otp_codes_isolation ON "customer_otp_codes"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
-- Hand-written (not in the drizzle snapshot), like the RLS blocks above.
-- One buyer's number reaches "orders" spelled several ways (national,
-- international, WhatsApp id); this reduces them all to the national number
-- without its trunk zero, so the dashboard can group guests by it. Mirrored in
-- TypeScript by phoneKey() in src/lib/phone.ts; a test holds the two together.
CREATE FUNCTION customer_phone_key(raw text) RETURNS text
LANGUAGE sql IMMUTABLE PARALLEL SAFE AS $$
  SELECT CASE
    WHEN d ~ '^201[0125][0-9]{8}$' THEN substr(d, 3)
    WHEN d ~ '^9665[0-9]{8}$' THEN substr(d, 4)
    ELSE d
  END
  FROM (
    SELECT regexp_replace(
      regexp_replace(
        translate(coalesce(raw, ''),
          U&'\0660\0661\0662\0663\0664\0665\0666\0667\0668\0669\06F0\06F1\06F2\06F3\06F4\06F5\06F6\06F7\06F8\06F9',
          '01234567890123456789'),
        '[^0-9]', '', 'g'),
      '^0+', '') AS d
  ) s
$$;--> statement-breakpoint
CREATE INDEX "orders_guest_phone_key" ON "orders" USING btree ("tenant_id", customer_phone_key("customer_phone")) WHERE "customer_id" IS NULL;
