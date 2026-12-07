ALTER TYPE "public"."missed_order_reason" ADD VALUE 'blocked_phone';--> statement-breakpoint
ALTER TYPE "public"."missed_order_reason" ADD VALUE 'phone_limit';--> statement-breakpoint
ALTER TYPE "public"."missed_order_reason" ADD VALUE 'phone_unconfirmed';--> statement-breakpoint
ALTER TYPE "public"."missed_order_reason" ADD VALUE 'bot_suspected';--> statement-breakpoint
CREATE TABLE "blocked_phones" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"phone_key" text NOT NULL,
	"phone" text NOT NULL,
	"note" text,
	"blocked_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "blocked_phones" ADD CONSTRAINT "blocked_phones_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "blocked_phones" ADD CONSTRAINT "blocked_phones_blocked_by_user_id_users_id_fk" FOREIGN KEY ("blocked_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "blocked_phones_tenant_phone_key" ON "blocked_phones" USING btree ("tenant_id","phone_key");--> statement-breakpoint
ALTER TABLE "blocked_phones" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "blocked_phones" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY blocked_phones_isolation ON "blocked_phones"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
