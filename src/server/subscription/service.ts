import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { plans, planPrices, subscriptions, type Plan, type Subscription } from "./schema";
import { PlanPriceUnavailableError } from "./errors";
import { addTermMonths } from "@/shared/billing-terms";

const TRIAL_DAYS = 14;

type Status = Subscription["status"];

const ALLOWED: Record<Status, Status[]> = {
  trialing: ["active", "past_due", "canceled"],
  active: ["past_due", "canceled"],
  past_due: ["active", "suspended", "canceled"],
  suspended: ["active", "canceled"],
  canceled: [],
};

export async function startTrial(tenantId: string, planKey: string, audit?: AuditActorInput): Promise<Subscription> {
  const [plan] = await db.select().from(plans).where(eq(plans.key, planKey)).limit(1);
  if (!plan) throw new Error(`Unknown plan: ${planKey}`);
  const trialEndsAt = new Date(Date.now() + TRIAL_DAYS * 24 * 60 * 60 * 1000);
  // subscriptions has no RLS; the withTenant wrap is for the audit insert's app.tenant_id.
  return withTenant(tenantId, async (tx) => {
    const [sub] = await tx
      .insert(subscriptions)
      .values({ tenantId, planId: plan.id, status: "trialing", trialEndsAt })
      .returning();
    await recordAuditEvent(
      { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      { action: "subscription.trial_started", entityType: "subscription", entityId: sub.id,
        summary: `Trial started on ${planKey}`, metadata: { planKey, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType },
      tx,
    );
    return sub;
  });
}

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/**
 * Moves a subscription to `next` if the state machine allows it.
 *
 * With `tx` it runs on the caller's transaction and reads the row FOR UPDATE,
 * so the check and the write cannot be separated by another run — that is what
 * lets the lifecycle job commit a status change, its notice and its email
 * together. Without one it opens its own.
 */
export async function transition(subscriptionId: string, next: Status, audit?: AuditActorInput, tx?: Tx): Promise<Subscription> {
  const run = async (t: Tx): Promise<Subscription> => {
    const [current] = await t.select().from(subscriptions).where(eq(subscriptions.id, subscriptionId)).limit(1).for("update");
    if (!current) throw new Error("Subscription not found");
    if (!ALLOWED[current.status].includes(next)) {
      throw new Error(`Invalid transition: ${current.status} -> ${next}`);
    }
    const [updated] = await t
      .update(subscriptions)
      .set({ status: next })
      .where(eq(subscriptions.id, subscriptionId))
      .returning();
    // A job-driven transition (no audit actor) records as `system`.
    await recordAuditEvent(
      { tenantId: current.tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      { action: "subscription.status_changed", entityType: "subscription", entityId: subscriptionId,
        summary: `Subscription ${current.status} → ${next}`,
        metadata: { before: current.status, after: next, roleKey: audit?.roleKey ?? null }, actorType: audit?.actorType ?? "system" },
      t,
    );
    return updated;
  };
  if (tx) return run(tx);
  const [row] = await db.select({ tenantId: subscriptions.tenantId }).from(subscriptions).where(eq(subscriptions.id, subscriptionId)).limit(1);
  if (!row) throw new Error("Subscription not found");
  return withTenant(row.tenantId, run);
}

export async function getActiveSubscription(tenantId: string): Promise<Subscription | null> {
  const [sub] = await db
    .select()
    .from(subscriptions)
    .where(eq(subscriptions.tenantId, tenantId))
    .limit(1);
  return sub ?? null;
}

export async function getPlanForTenant(tenantId: string) {
  const [row] = await db
    .select({ plan: plans })
    .from(subscriptions)
    .innerJoin(plans, eq(plans.id, subscriptions.planId))
    .where(eq(subscriptions.tenantId, tenantId))
    .limit(1);
  return row?.plan ?? null;
}

/** The currency `plans.price_monthly` mirrors — the platform's home currency. */
export const BASE_CURRENCY = "EGP";

/**
 * Every plan, cheapest first, with `priceMonthly` READ FROM `plan_prices` (the
 * base-currency row). `plan_prices` is the source of truth for what a plan
 * costs; the pricing page, the subscribe fork and the admin console all price
 * from this function, so they cannot disagree with an invoice.
 */
export async function listPlans(): Promise<Plan[]> {
  const rows = await db
    .select({ plan: plans, price: planPrices.priceMonthly })
    .from(plans)
    .leftJoin(planPrices, and(eq(planPrices.planId, plans.id), eq(planPrices.currency, BASE_CURRENCY)));
  return rows
    .map((r) => ({ ...r.plan, priceMonthly: r.price ?? r.plan.priceMonthly }))
    .sort((x, y) => Number(x.priceMonthly) - Number(y.priceMonthly));
}

export type PlanPriceQuote = { priceMonthly: string; currency: string; provisional: boolean };

/** A plan's monthly list price in one currency — what an invoice for a tenant
 *  billing in that currency is priced from. Throws rather than fall back to the
 *  plan's base price: see PlanPriceUnavailableError. `provisional` marks a
 *  price nobody has confirmed; billing refuses to self-serve an invoice at it. */
export async function getPlanPrice(planId: string, currency: string): Promise<PlanPriceQuote> {
  const [row] = await db
    .select({ priceMonthly: planPrices.priceMonthly, currency: planPrices.currency, provisional: planPrices.provisional })
    .from(planPrices)
    .where(and(eq(planPrices.planId, planId), eq(planPrices.currency, currency)))
    .limit(1);
  if (!row) throw new PlanPriceUnavailableError(planId, currency);
  return row;
}

/** Every plan's monthly price in one currency, keyed by plan id. Plans with no
 *  price in that currency are simply absent. */
export async function listPlanPrices(currency: string): Promise<Record<string, { priceMonthly: string; provisional: boolean }>> {
  const rows = await db.select().from(planPrices).where(eq(planPrices.currency, currency));
  return Object.fromEntries(rows.map((r) => [r.planId, { priceMonthly: r.priceMonthly, provisional: r.provisional }]));
}

export type ActivatedPeriod = { periodStart: Date; periodEnd: Date };

type ActivateOptions = { termMonths?: number; now?: Date };

const auditContext = (tenantId: string, audit?: AuditActorInput) =>
  ({ tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() });

/** Nothing scheduled, nothing overdue: what every fresh period starts from. */
const CLEAN_SLATE = { dunningAnchorAt: null, pendingPlanId: null, pendingTermMonths: null, pendingPeriodEnd: null } as const;

/**
 * Set the tenant's subscription active on a plan for one paid term, ON THE
 * CALLER'S TRANSACTION — so marking the invoice paid and activating commit or
 * roll back together.
 *
 * The period runs `termMonths` calendar months. It starts now — unless the
 * tenant is renewing the SAME plan while its period is still running, in which
 * case the new term is appended to the end of the current one, so paying early
 * never forfeits days already paid for. The day-of-month the subscription bills
 * on is carried across renewals (a 31st stays month-end; see addTermMonths).
 * Returns the period this payment bought (the caller stamps it on the invoice).
 */
export async function activateSubscriptionInTx(
  tx: Tx,
  tenantId: string,
  planId: string,
  audit?: AuditActorInput,
  opts: ActivateOptions = {},
): Promise<ActivatedPeriod> {
  const now = opts.now ?? new Date();
  const termMonths = opts.termMonths ?? 1;
  const [current] = await tx.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)).limit(1).for("update");
  if (!current) throw new Error("Subscription not found");
  const renewing = current.status === "active" && current.planId === planId
    && current.currentPeriodEnd !== null && current.currentPeriodEnd > now;
  const periodStart = renewing ? current.currentPeriodEnd! : now;
  const anchorDay = (renewing ? current.currentPeriodStart ?? periodStart : periodStart).getUTCDate();
  const periodEnd = addTermMonths(periodStart, termMonths, anchorDay);
  const [sub] = await tx.update(subscriptions)
    .set({
      ...CLEAN_SLATE,
      planId, status: "active", termMonths,
      currentPeriodStart: renewing ? current.currentPeriodStart ?? now : now,
      currentPeriodEnd: periodEnd,
    })
    .where(eq(subscriptions.id, current.id))
    .returning();
  await recordAuditEvent(
    auditContext(tenantId, audit),
    {
      action: "subscription.activated",
      entityType: "subscription",
      entityId: sub.id,
      summary: `Subscription activated for ${termMonths} month(s)`,
      metadata: {
        planId, termMonths, renewed: renewing,
        periodStart: periodStart.toISOString(), periodEnd: periodEnd.toISOString(),
        roleKey: audit?.roleKey ?? null,
      },
      actorType: audit?.actorType,
    },
    tx,
  );
  return { periodStart, periodEnd };
}

/** `activateSubscriptionInTx` in a transaction of its own. */
export async function activateSubscriptionForPlan(
  tenantId: string,
  planId: string,
  audit?: AuditActorInput,
  opts: ActivateOptions = {},
): Promise<ActivatedPeriod> {
  // subscriptions has no RLS; the withTenant wrap is for the audit insert's app.tenant_id.
  return withTenant(tenantId, (tx) => activateSubscriptionInTx(tx, tenantId, planId, audit, opts));
}

/**
 * A paid-for DOWNGRADE: the cheaper plan is recorded as pending and takes over
 * when the current paid period ends — there is no refund, so the tenant keeps
 * what it has paid for until then. The lifecycle job applies it (and
 * entitlements honours it at read time if the job is late). Returns the period
 * the payment bought, which starts where the current one ends.
 */
export async function scheduleDowngradeInTx(
  tx: Tx,
  tenantId: string,
  planId: string,
  audit?: AuditActorInput,
  opts: { termMonths?: number } = {},
): Promise<ActivatedPeriod> {
  const termMonths = opts.termMonths ?? 1;
  const [current] = await tx.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)).limit(1).for("update");
  if (!current?.currentPeriodEnd) throw new Error("No running period to schedule a downgrade after");
  const periodStart = current.currentPeriodEnd;
  const periodEnd = addTermMonths(periodStart, termMonths, (current.currentPeriodStart ?? periodStart).getUTCDate());
  await tx.update(subscriptions)
    .set({ pendingPlanId: planId, pendingTermMonths: termMonths, pendingPeriodEnd: periodEnd })
    .where(eq(subscriptions.id, current.id));
  await recordAuditEvent(
    auditContext(tenantId, audit),
    {
      action: "subscription.downgrade_scheduled", entityType: "subscription", entityId: current.id,
      summary: `Plan change scheduled for ${periodStart.toISOString().slice(0, 10)}`,
      metadata: { fromPlanId: current.planId, toPlanId: planId, termMonths, effectiveAt: periodStart.toISOString(), periodEnd: periodEnd.toISOString(), roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    },
    tx,
  );
  return { periodStart, periodEnd };
}

/**
 * Applies a due pending downgrade: the subscription moves onto the pending plan
 * for the period that was paid for. Idempotent — a subscription with nothing
 * pending is returned untouched.
 */
export async function applyPendingPlanInTx(tx: Tx, subscriptionId: string): Promise<Subscription | null> {
  const [current] = await tx.select().from(subscriptions).where(eq(subscriptions.id, subscriptionId)).limit(1).for("update");
  if (!current?.pendingPlanId || !current.pendingPeriodEnd || !current.currentPeriodEnd) return null;
  const [sub] = await tx.update(subscriptions)
    .set({
      ...CLEAN_SLATE,
      planId: current.pendingPlanId,
      termMonths: current.pendingTermMonths ?? 1,
      currentPeriodStart: current.currentPeriodEnd,
      currentPeriodEnd: current.pendingPeriodEnd,
    })
    .where(eq(subscriptions.id, current.id))
    .returning();
  await recordAuditEvent(
    auditContext(current.tenantId),
    {
      action: "subscription.plan_changed", entityType: "subscription", entityId: current.id,
      summary: "Scheduled plan change applied",
      metadata: { fromPlanId: current.planId, toPlanId: current.pendingPlanId, periodEnd: current.pendingPeriodEnd.toISOString() },
      actorType: "system",
    },
    tx,
  );
  return sub;
}

/**
 * An admin grants a period without a payment ("force active", or "mark paid"
 * with no invoice to settle): the subscription is active UNTIL A REAL DATE, so
 * entitlement and the lifecycle job agree with the status. It used to flip
 * `status` alone, which left a subscription the job could neither remind nor
 * expire. Not revenue — no invoice, so platform MRR does not count it.
 */
export async function grantSubscriptionPeriodInTx(
  tx: Tx,
  tenantId: string,
  until: Date,
  audit?: AuditActorInput,
  now: Date = new Date(),
): Promise<Subscription> {
  if (!(until > now)) throw new Error("A granted period must end in the future");
  const [sub] = await tx.update(subscriptions)
    .set({ ...CLEAN_SLATE, status: "active", currentPeriodStart: now, currentPeriodEnd: until })
    .where(eq(subscriptions.tenantId, tenantId))
    .returning();
  if (!sub) throw new Error("Subscription not found");
  await recordAuditEvent(
    auditContext(tenantId, audit),
    {
      action: "subscription.period_granted", entityType: "subscription", entityId: sub.id,
      summary: `Subscription set active until ${until.toISOString().slice(0, 10)} without payment`,
      metadata: { periodStart: now.toISOString(), periodEnd: until.toISOString(), roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    },
    tx,
  );
  return sub;
}
