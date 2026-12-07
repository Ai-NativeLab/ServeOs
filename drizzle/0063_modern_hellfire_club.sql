CREATE TYPE "public"."tracking_outbox_status" AS ENUM('queued', 'sent', 'failed', 'skipped');--> statement-breakpoint
CREATE TYPE "public"."tracking_relay_provider" AS ENUM('meta', 'tiktok');--> statement-breakpoint
CREATE TABLE "tracking_event_outbox" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"provider" "tracking_relay_provider" NOT NULL,
	"event_name" text NOT NULL,
	"event_id" text NOT NULL,
	"payload" jsonb NOT NULL,
	"status" "tracking_outbox_status" DEFAULT 'queued' NOT NULL,
	"attempts" integer DEFAULT 0 NOT NULL,
	"next_attempt_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_error" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "tracking_event_outbox" ADD CONSTRAINT "tracking_event_outbox_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "tracking_event_outbox" ADD CONSTRAINT "tracking_event_outbox_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "tracking_event_outbox_event" ON "tracking_event_outbox" USING btree ("tenant_id","provider","event_id");--> statement-breakpoint
CREATE INDEX "tracking_event_outbox_claim" ON "tracking_event_outbox" USING btree ("status","next_attempt_at");--> statement-breakpoint
ALTER TABLE "tracking_event_outbox" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "tracking_event_outbox" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY tracking_event_outbox_isolation ON "tracking_event_outbox"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
