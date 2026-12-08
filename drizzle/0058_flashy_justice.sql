CREATE TABLE "api_pii_reads" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"api_key_id" uuid NOT NULL,
	"key_prefix" text NOT NULL,
	"request_id" text NOT NULL,
	"entity_type" text NOT NULL,
	"entity_ids" jsonb NOT NULL,
	"fields" jsonb NOT NULL,
	"replayed" boolean DEFAULT false NOT NULL,
	"fingerprint" jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "api_rate_buckets" (
	"bucket" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"request_count" integer DEFAULT 0 NOT NULL,
	CONSTRAINT "api_rate_buckets_bucket_window_start_pk" PRIMARY KEY("bucket","window_start")
);
--> statement-breakpoint
ALTER TABLE "api_idempotency_keys" ADD COLUMN "pii_view" jsonb;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD COLUMN "include_customer_contact" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD COLUMN "slow_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "webhook_endpoints" ADD COLUMN "throttled_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "webhook_events" ADD COLUMN "payload_purged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "api_pii_reads" ADD CONSTRAINT "api_pii_reads_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "api_pii_reads_tenant_created" ON "api_pii_reads" USING btree ("tenant_id","created_at");--> statement-breakpoint
ALTER TABLE "api_pii_reads" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "api_pii_reads" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY api_pii_reads_isolation ON "api_pii_reads"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
