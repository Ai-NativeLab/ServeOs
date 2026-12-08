CREATE TABLE "reconciliation_exceptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"run_id" uuid NOT NULL,
	"layer" text NOT NULL,
	"type" text NOT NULL,
	"fingerprint" text NOT NULL,
	"amount_minor" bigint DEFAULT 0 NOT NULL,
	"expected_minor" bigint,
	"actual_minor" bigint,
	"order_id" uuid,
	"order_payment_id" uuid,
	"refund_id" uuid,
	"shift_id" uuid,
	"settlement_line_id" uuid,
	"detail" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"resolved_by_user_id" uuid,
	"resolved_at" timestamp with time zone,
	"resolution_note" text,
	"carried_from_exception_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reconciliation_exceptions_layer" CHECK ("reconciliation_exceptions"."layer" in ('order_tender','cash_drawer','settlement'))
);
--> statement-breakpoint
CREATE TABLE "reconciliation_runs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"business_date" date NOT NULL,
	"timezone" text NOT NULL,
	"window_start" timestamp with time zone NOT NULL,
	"window_end" timestamp with time zone NOT NULL,
	"kind" text DEFAULT 'daily_close' NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"provisional" boolean DEFAULT false NOT NULL,
	"corrects_run_id" uuid,
	"correction_reason" text,
	"layer_status" jsonb NOT NULL,
	"totals" jsonb NOT NULL,
	"expected_cash_minor" bigint DEFAULT 0 NOT NULL,
	"counted_cash_minor" bigint DEFAULT 0 NOT NULL,
	"variance_minor" bigint DEFAULT 0 NOT NULL,
	"matched_lines" integer DEFAULT 0 NOT NULL,
	"unmatched_lines" integer DEFAULT 0 NOT NULL,
	"fees_minor" bigint DEFAULT 0 NOT NULL,
	"exception_count" integer DEFAULT 0 NOT NULL,
	"run_by_user_id" uuid,
	"closed_by_user_id" uuid,
	"closed_at" timestamp with time zone,
	"digest" text,
	"audit_event_id" uuid,
	"audit_seq" integer,
	"audit_entry_hash" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "reconciliation_runs_kind" CHECK ("reconciliation_runs"."kind" in ('daily_close','correction')),
	CONSTRAINT "reconciliation_runs_status" CHECK ("reconciliation_runs"."status" in ('open','superseded','closed')),
	CONSTRAINT "reconciliation_runs_correction" CHECK (("reconciliation_runs"."kind" = 'correction') = ("reconciliation_runs"."corrects_run_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "reconciliation_exceptions" ADD CONSTRAINT "reconciliation_exceptions_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_exceptions" ADD CONSTRAINT "reconciliation_exceptions_run_id_reconciliation_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."reconciliation_runs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reconciliation_runs" ADD CONSTRAINT "reconciliation_runs_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "reconciliation_exceptions_run_fingerprint" ON "reconciliation_exceptions" USING btree ("run_id","fingerprint");--> statement-breakpoint
CREATE INDEX "reconciliation_exceptions_run" ON "reconciliation_exceptions" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "reconciliation_runs_tenant_day" ON "reconciliation_runs" USING btree ("tenant_id","business_date");--> statement-breakpoint
CREATE UNIQUE INDEX "reconciliation_runs_one_open" ON "reconciliation_runs" USING btree ("tenant_id","business_date") WHERE status = 'open';--> statement-breakpoint
CREATE UNIQUE INDEX "reconciliation_runs_one_close" ON "reconciliation_runs" USING btree ("tenant_id","business_date") WHERE status = 'closed' and kind = 'daily_close';--> statement-breakpoint
ALTER TABLE "reconciliation_runs" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reconciliation_runs" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY reconciliation_runs_isolation ON "reconciliation_runs"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
ALTER TABLE "reconciliation_exceptions" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "reconciliation_exceptions" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY reconciliation_exceptions_isolation ON "reconciliation_exceptions"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
CREATE FUNCTION reconciliation_runs_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status IN ('closed', 'superseded') THEN
    RAISE EXCEPTION 'reconciliation run % is % and cannot change', OLD.id, OLD.status USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER reconciliation_runs_immutable BEFORE UPDATE ON "reconciliation_runs"
  FOR EACH ROW EXECUTE FUNCTION reconciliation_runs_immutable();--> statement-breakpoint
CREATE FUNCTION reconciliation_exceptions_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM reconciliation_runs r WHERE r.id = OLD.run_id AND r.status IN ('closed', 'superseded')) THEN
    RAISE EXCEPTION 'reconciliation exception % belongs to a % run and cannot change', OLD.id,
      (SELECT r.status FROM reconciliation_runs r WHERE r.id = OLD.run_id) USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END $$;--> statement-breakpoint
CREATE TRIGGER reconciliation_exceptions_immutable BEFORE UPDATE ON "reconciliation_exceptions"
  FOR EACH ROW EXECUTE FUNCTION reconciliation_exceptions_immutable();
