CREATE TABLE "product_feed_generations" (
	"id" uuid PRIMARY KEY NOT NULL,
	"tenant_id" uuid NOT NULL,
	"vendor" "product_feed_vendor" NOT NULL,
	"chunk_count" integer,
	"item_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"published_at" timestamp with time zone,
	"replaced_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "product_feed_runs" ADD COLUMN "lease_token" uuid;--> statement-breakpoint
ALTER TABLE "product_feed_runs" ADD COLUMN "context_key" text;--> statement-breakpoint
ALTER TABLE "product_feed_generations" ADD CONSTRAINT "product_feed_generations_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "product_feed_generations_tenant_vendor" ON "product_feed_generations" USING btree ("tenant_id","vendor","replaced_at");--> statement-breakpoint
ALTER TABLE "product_feed_generations" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "product_feed_generations" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY product_feed_generations_isolation ON "product_feed_generations"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
