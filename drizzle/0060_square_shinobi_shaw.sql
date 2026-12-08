CREATE TYPE "public"."marketing_send_status" AS ENUM('queued', 'sent', 'skipped', 'failed');--> statement-breakpoint
CREATE TYPE "public"."marketing_campaign_status" AS ENUM('draft', 'scheduled', 'sending', 'completed', 'cancelled');--> statement-breakpoint
CREATE TABLE "marketing_campaigns" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"channel" "marketing_channel" NOT NULL,
	"segment" jsonb NOT NULL,
	"email_subject" text,
	"email_body" text,
	"template_name" text,
	"template_language" text,
	"template_params" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" "marketing_campaign_status" DEFAULT 'draft' NOT NULL,
	"scheduled_for" timestamp with time zone,
	"recipient_count" integer,
	"created_by_user_id" uuid NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"started_at" timestamp with time zone,
	"completed_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "marketing_sends" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"campaign_id" uuid NOT NULL,
	"channel" "marketing_channel" NOT NULL,
	"consent_id" uuid NOT NULL,
	"address" text NOT NULL,
	"phone" text NOT NULL,
	"status" "marketing_send_status" DEFAULT 'queued' NOT NULL,
	"skip_reason" text,
	"provider_message_id" text,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "whatsapp_templates" ADD COLUMN "category" text;--> statement-breakpoint
ALTER TABLE "whatsapp_templates" ADD COLUMN "body_text" text;--> statement-breakpoint
ALTER TABLE "marketing_campaigns" ADD CONSTRAINT "marketing_campaigns_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "marketing_sends" ADD CONSTRAINT "marketing_sends_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "marketing_sends" ADD CONSTRAINT "marketing_sends_campaign_id_marketing_campaigns_id_fk" FOREIGN KEY ("campaign_id") REFERENCES "public"."marketing_campaigns"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "marketing_campaigns_tenant_status" ON "marketing_campaigns" USING btree ("tenant_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "marketing_sends_campaign_address" ON "marketing_sends" USING btree ("campaign_id","address");--> statement-breakpoint
CREATE INDEX "marketing_sends_claim" ON "marketing_sends" USING btree ("status","next_attempt_at");--> statement-breakpoint
CREATE INDEX "marketing_sends_cap" ON "marketing_sends" USING btree ("tenant_id","channel","address","sent_at");--> statement-breakpoint
CREATE INDEX "marketing_sends_provider_id" ON "marketing_sends" USING btree ("provider_message_id");--> statement-breakpoint
ALTER TABLE "marketing_campaigns" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "marketing_campaigns" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY marketing_campaigns_isolation ON "marketing_campaigns"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "marketing_sends" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "marketing_sends" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY marketing_sends_isolation ON "marketing_sends"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
