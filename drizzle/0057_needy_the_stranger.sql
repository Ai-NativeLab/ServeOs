CREATE TABLE "whatsapp_opt_outs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"wa_id" text NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
DROP INDEX "whatsapp_conversations_tenant_wa";--> statement-breakpoint
ALTER TABLE "orders" ADD COLUMN "whatsapp_opt_in" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_accounts" ADD COLUMN "is_default" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_accounts" ADD COLUMN "needs_reconnect_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_conversations" ADD COLUMN "account_id" uuid;--> statement-breakpoint
ALTER TABLE "whatsapp_status_queue" ADD COLUMN "last_error" text;--> statement-breakpoint
ALTER TABLE "whatsapp_templates" ADD COLUMN "status_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "whatsapp_opt_outs" ADD CONSTRAINT "whatsapp_opt_outs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_opt_outs_tenant_wa" ON "whatsapp_opt_outs" USING btree ("tenant_id","wa_id");--> statement-breakpoint
ALTER TABLE "whatsapp_conversations" ADD CONSTRAINT "whatsapp_conversations_account_id_whatsapp_accounts_id_fk" FOREIGN KEY ("account_id") REFERENCES "public"."whatsapp_accounts"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_accounts_tenant_default" ON "whatsapp_accounts" USING btree ("tenant_id") WHERE is_default;--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_conversations_tenant_account_wa" ON "whatsapp_conversations" USING btree ("tenant_id","account_id","wa_id");--> statement-breakpoint
CREATE UNIQUE INDEX "whatsapp_conversations_tenant_wa_legacy" ON "whatsapp_conversations" USING btree ("tenant_id","wa_id") WHERE account_id IS NULL;--> statement-breakpoint
ALTER TABLE "whatsapp_opt_outs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "whatsapp_opt_outs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY whatsapp_opt_outs_isolation ON "whatsapp_opt_outs"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
