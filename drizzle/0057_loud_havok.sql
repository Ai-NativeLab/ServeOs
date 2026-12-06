CREATE TABLE "subscription_notices" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"subscription_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"period_key" text NOT NULL,
	"sent_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "plan_prices" ADD COLUMN "provisional" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "dunning_anchor_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "pending_plan_id" uuid;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "pending_term_months" integer;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD COLUMN "pending_period_end" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "credit" numeric DEFAULT '0' NOT NULL;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "proof_submitted_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "subscription_notices" ADD CONSTRAINT "subscription_notices_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscription_notices" ADD CONSTRAINT "subscription_notices_subscription_id_subscriptions_id_fk" FOREIGN KEY ("subscription_id") REFERENCES "public"."subscriptions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "subscription_notices_once" ON "subscription_notices" USING btree ("subscription_id","kind","period_key");--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_pending_plan_id_plans_id_fk" FOREIGN KEY ("pending_plan_id") REFERENCES "public"."plans"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" DROP COLUMN "reminder_stage";--> statement-breakpoint
-- HAND-APPENDED from here down (not generated). Three things drizzle-kit cannot
-- write: the usage-counter cleanup that has to run BEFORE its unique index, the
-- RLS block for the one new tenant table (per drizzle/0019_*.sql), and the
-- rollout grace for subscriptions that predate expiry.
--
-- usage-merge:begin
-- 1. Re-key every counter to the first instant of its month IN THE TENANT'S
--    TIME ZONE. Rows were keyed at the first of the month in the server's zone;
--    +12 hours lands safely inside that month in any zone, and the month is
--    then truncated where the tenant lives. Without this, this month's count
--    would restart from zero on deploy.
UPDATE "usage_counters" u
SET "period_start" = (date_trunc('month', (u."period_start" + interval '12 hours') AT TIME ZONE t."timezone")) AT TIME ZONE t."timezone"
FROM "tenants" t
WHERE t."id" = u."tenant_id";--> statement-breakpoint
-- 2. The old increment was a read-then-write, so two concurrent first orders of
--    a month could each insert a row. Fold duplicates into the lowest-id row —
--    counts summed, highest alert level kept — so the unique index can exist.
WITH merged AS (
  SELECT "tenant_id", "metric", "period_start",
         (array_agg("id" ORDER BY "id"))[1] AS keep_id,
         SUM("count")::integer AS total,
         MAX("alert_level") AS level
  FROM "usage_counters"
  GROUP BY "tenant_id", "metric", "period_start"
  HAVING COUNT(*) > 1
), kept AS (
  UPDATE "usage_counters" u SET "count" = m.total, "alert_level" = m.level
  FROM merged m WHERE u."id" = m.keep_id
  RETURNING u."id"
)
DELETE FROM "usage_counters" u USING merged m
WHERE u."tenant_id" = m."tenant_id" AND u."metric" = m."metric"
  AND u."period_start" = m."period_start" AND u."id" <> m.keep_id;--> statement-breakpoint
-- usage-merge:end
CREATE UNIQUE INDEX "usage_counters_tenant_metric_period" ON "usage_counters" USING btree ("tenant_id","metric","period_start");--> statement-breakpoint
ALTER TABLE "subscription_notices" ENABLE ROW LEVEL SECURITY;--> statement-breakpoint
ALTER TABLE "subscription_notices" FORCE ROW LEVEL SECURITY;--> statement-breakpoint
CREATE POLICY subscription_notices_isolation ON "subscription_notices"
  USING (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid)
  WITH CHECK (tenant_id = nullif(current_setting('app.tenant_id', true), '')::uuid);--> statement-breakpoint
-- rollout-grace:begin
-- ROLLOUT GRACE. Until this release a paid activation was always one month and
-- never expired, so entitlement-by-date would drop every tenant who paid more
-- than about five weeks ago the moment this ships, and the first job run would
-- tell them "you keep your plan for 7 more days" about a period that ended
-- months back. Instead: every subscription on a paid plan whose period has
-- already ended, or that never had one, gets a period ending 30 days after this
-- migration runs. The normal sequence then applies, truthfully — reminders at 7
-- days and 1 day, then past_due with its grace period.
--
-- Not revenue: no invoice is written, so platform MRR does not count it.
-- suspended and canceled are deliberate states and are left alone.
UPDATE "subscriptions" s
SET "status" = 'active',
    "current_period_start" = COALESCE(s."current_period_start", now()),
    "current_period_end" = now() + interval '30 days'
FROM "plans" p
WHERE p."id" = s."plan_id" AND p."price_monthly" > 0
  AND s."status" IN ('active', 'past_due')
  AND (s."current_period_end" IS NULL OR s."current_period_end" <= now());--> statement-breakpoint
-- The same for a trial on a paid plan that has already run out (the seeded demo
-- tenants trial a paid plan): 30 more days rather than an instant drop to Free.
UPDATE "subscriptions" s
SET "trial_ends_at" = now() + interval '30 days'
FROM "plans" p
WHERE p."id" = s."plan_id" AND p."price_monthly" > 0
  AND s."status" = 'trialing'
  AND s."trial_ends_at" IS NOT NULL AND s."trial_ends_at" <= now();
-- rollout-grace:end
