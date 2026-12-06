CREATE TABLE "plan_prices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"plan_id" uuid NOT NULL,
	"currency" text NOT NULL,
	"price_monthly" numeric NOT NULL
);
--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "term_months" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "reminder_stage" text;--> statement-breakpoint
ALTER TABLE "usage_counters" ADD COLUMN "alert_level" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "term" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "term_months" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "period_start" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "period_end" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "plan_prices" ADD CONSTRAINT "plan_prices_plan_id_plans_id_fk" FOREIGN KEY ("plan_id") REFERENCES "public"."plans"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "plan_prices_plan_currency" ON "plan_prices" USING btree ("plan_id","currency");--> statement-breakpoint
-- HAND-APPENDED (not generated). No RLS block: plan_prices is a control table
-- like plans — platform price data with no tenant_id — and the three ALTERed
-- tables are control tables already.
--
-- Every existing plan gets a price row in its own base currency, so invoicing
-- keeps working the moment this deploys. Prices in any OTHER currency (SAR) are
-- written only by seedDefaultPlans, where they are marked provisional — a
-- migration is the wrong place to mint a price nobody has confirmed.
INSERT INTO "plan_prices" ("plan_id", "currency", "price_monthly")
SELECT "id", "currency", "price_monthly" FROM "plans"
ON CONFLICT ("plan_id", "currency") DO NOTHING;--> statement-breakpoint
-- Invoices paid before billing terms existed each activated ONE month from the
-- moment they were paid. Stamping that period is what lets platform MRR read
-- history from invoices instead of projecting today's subscription state back.
UPDATE "invoices"
SET "period_start" = "paid_at", "period_end" = "paid_at" + interval '1 month'
WHERE "status" = 'paid' AND "paid_at" IS NOT NULL AND "period_start" IS NULL;
