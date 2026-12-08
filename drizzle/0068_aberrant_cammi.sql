CREATE TABLE "settlement_batches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"external_batch_id" text NOT NULL,
	"payout_date" date NOT NULL,
	"currency" text NOT NULL,
	"gross_minor" bigint NOT NULL,
	"fee_minor" bigint NOT NULL,
	"net_minor" bigint NOT NULL,
	"reported_net_minor" bigint,
	"line_count" integer NOT NULL,
	"imported_by_user_id" uuid,
	"fetched_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "settlement_lines" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"batch_id" uuid NOT NULL,
	"provider" text NOT NULL,
	"processor_txn_id" text NOT NULL,
	"type" text NOT NULL,
	"gross_minor" bigint NOT NULL,
	"fee_minor" bigint NOT NULL,
	"net_minor" bigint NOT NULL,
	"match_status" text NOT NULL,
	"expected_minor" bigint,
	"order_payment_id" uuid,
	"refund_payment_id" uuid,
	"order_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "settlement_lines_type" CHECK ("settlement_lines"."type" in ('payment','refund','fee','adjustment'))
);
--> statement-breakpoint
ALTER TABLE "settlement_batches" ADD CONSTRAINT "settlement_batches_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_lines" ADD CONSTRAINT "settlement_lines_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "settlement_lines" ADD CONSTRAINT "settlement_lines_batch_id_settlement_batches_id_fk" FOREIGN KEY ("batch_id") REFERENCES "public"."settlement_batches"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "settlement_batches_external" ON "settlement_batches" USING btree ("tenant_id","provider","external_batch_id");--> statement-breakpoint
CREATE INDEX "settlement_batches_payout" ON "settlement_batches" USING btree ("tenant_id","payout_date");--> statement-breakpoint
CREATE INDEX "settlement_lines_txn" ON "settlement_lines" USING btree ("tenant_id","provider","processor_txn_id");--> statement-breakpoint
CREATE INDEX "settlement_lines_batch" ON "settlement_lines" USING btree ("batch_id");--> statement-breakpoint
ALTER TABLE "settlement_batches" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "settlement_batches" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY settlement_batches_isolation ON "settlement_batches"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "settlement_lines" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "settlement_lines" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY settlement_lines_isolation ON "settlement_lines"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);
