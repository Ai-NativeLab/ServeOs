CREATE TABLE "order_attribution" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"order_id" uuid NOT NULL,
	"source" text NOT NULL,
	"utm_source" text,
	"utm_medium" text,
	"utm_campaign" text,
	"utm_term" text,
	"utm_content" text,
	"fbclid" text,
	"ttclid" text,
	"gclid" text,
	"referrer" text,
	"landing_path" text,
	"first_seen_at" timestamp with time zone,
	"ad_consent" boolean DEFAULT false NOT NULL,
	"client_ip" text,
	"user_agent" text,
	"fbp" text,
	"ttp" text,
	"event_source_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "order_attribution" ADD CONSTRAINT "order_attribution_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "order_attribution" ADD CONSTRAINT "order_attribution_order_id_orders_id_fk" FOREIGN KEY ("order_id") REFERENCES "public"."orders"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "order_attribution_order" ON "order_attribution" USING btree ("order_id");--> statement-breakpoint
CREATE INDEX "order_attribution_tenant_source" ON "order_attribution" USING btree ("tenant_id","source");--> statement-breakpoint
ALTER TABLE "order_attribution" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "order_attribution" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY order_attribution_isolation ON "order_attribution"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
