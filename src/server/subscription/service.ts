import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { plans, planPrices, subscriptions, type Subscription } from "./schema";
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

export async function transition(subscriptionId: string, next: Status, audit?: AuditActorInput): Promise<Subscription> {
  const [current] = await db.select().from(subscriptions).where(eq(subscriptions.id, subscriptionId)).limit(1);
  if (!current) throw new Error("Subscription not found");
  if (!ALLOWED[current.status].includes(next)) {
    throw new Error(`Invalid transition: ${current.status} -> ${next}`);
  }
  return withTenant(current.tenantId, async (tx) => {
    const [updated] = await tx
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
      tx,
    );
    return updated;
  });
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

export async function listPlans() {
  return db.select().from(plans).orderBy(plans.priceMonthly);
}

/** A plan's monthly list price in one currency — what an invoice for a tenant
 *  billing in that currency is priced from. Throws rather than fall back to the
 *  plan's base price: see PlanPriceUnavailableError. */
export async function getPlanPrice(planId: string, currency: string): Promise<{ priceMonthly: string; currency: string }> {
  const [row] = await db
    .select({ priceMonthly: planPrices.priceMonthly, currency: planPrices.currency })
    .from(planPrices)
    .where(and(eq(planPrices.planId, planId), eq(planPrices.currency, currency)))
    .limit(1);
  if (!row) throw new PlanPriceUnavailableError(planId, currency);
  return row;
}

/** Every plan's monthly price in one currency, keyed by plan id. Plans with no
 *  price in that currency are simply absent. */
export async function listPlanPrices(currency: string): Promise<Record<string, string>> {
  const rows = await db.select().from(planPrices).where(eq(planPrices.currency, currency));
  return Object.fromEntries(rows.map((r) => [r.planId, r.priceMonthly]));
}

export type ActivatedPeriod = { periodStart: Date; periodEnd: Date };

/**
 * Set the tenant's subscription active on a plan for one paid term.
 *
 * The period runs `termMonths` calendar months. It starts now — unless the
 * tenant is renewing the SAME plan while its paid period is still running, in
 * which case the new term is appended to the end of the current one, so paying
 * early never forfeits days already paid for. Returns the period this payment
 * bought (the caller stamps it on the invoice).
 */
export async function activateSubscriptionForPlan(
  tenantId: string,
  planId: string,
  audit?: AuditActorInput,
  opts: { termMonths?: number; now?: Date } = {},
): Promise<ActivatedPeriod> {
  const now = opts.now ?? new Date();
  const termMonths = opts.termMonths ?? 1;
  // subscriptions has no RLS; the withTenant wrap is for the audit insert's app.tenant_id.
  return withTenant(tenantId, async (tx) => {
    const [current] = await tx.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)).limit(1).for("update");
    const renewing = current?.status === "active" && current.planId === planId
      && current.currentPeriodEnd !== null && current.currentPeriodEnd > now;
    const periodStart = renewing ? current.currentPeriodEnd! : now;
    const periodEnd = addTermMonths(periodStart, termMonths);
    const [sub] = await tx.update(subscriptions)
      .set({
        planId, status: "active", termMonths, reminderStage: null,
        currentPeriodStart: renewing ? current.currentPeriodStart ?? now : now,
        currentPeriodEnd: periodEnd,
      })
      .where(eq(subscriptions.tenantId, tenantId))
      .returning();
    await recordAuditEvent(
      { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      {
        action: "subscription.activated",
        entityType: "subscription",
        entityId: sub?.id ?? tenantId,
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
  });
}
