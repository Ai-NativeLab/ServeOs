import { and, desc, eq, gt, isNotNull, ne } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { invoices, type Invoice } from "./schema";
import { plans, planPrices, subscriptions, type Subscription } from "@/server/subscription/schema";
import {
  activateSubscriptionInTx, scheduleDowngradeInTx, getPlanPrice, type ActivatedPeriod,
} from "@/server/subscription/service";
import { PlanChangeScheduledError, PlanPriceProvisionalError } from "@/server/subscription/errors";
import { lapsesAt, resumedDunningAnchor } from "@/server/subscription/entitled";
import { PaymentAlreadyResolvedError, InvalidProofError } from "@/server/payments/offline";
import { money } from "@/server/ordering/service";
import { notify } from "@/server/notifications/service";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { sanitizeHttpUrl } from "@/lib/safe-url";
import { billingTerm, termTotal, toMinorUnits, type BillingTermKey } from "@/shared/billing-terms";
import { OutstandingInvoiceExistsError } from "./errors";
import { ManualBillingProvider } from "./manual-provider";
import type { BillingProvider } from "./provider";
import { tenants } from "@/server/tenancy/schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Postgres unique-violation error code. */
const UNIQUE_VIOLATION = "23505";

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code ?? (err as { cause?: { code?: unknown } }).cause?.code;
  return code === UNIQUE_VIOLATION;
}

/** Integer minor units → the 2dp string a money column takes, through the
 *  project's `money()` so a non-finite amount can never reach an invoice. */
const minorToMoney = (minor: number): string => money(minor / 100);

const auditContext = (tenantId: string, audit?: AuditActorInput) =>
  ({ tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() });

/** A platform admin acting on a tenant's invoice, as an audit actor. */
const adminActor = (adminUserId: string | null | undefined): AuditActorInput | undefined =>
  adminUserId ? { actorUserId: adminUserId, actorType: "user", roleKey: "platform_admin", fingerprint: emptyFingerprint() } : undefined;

/** invoices is a control table (like subscriptions/plans) → plain db, matching ManualBillingProvider. */
export async function listInvoicesForTenant(tenantId: string): Promise<Invoice[]> {
  return db.select().from(invoices).where(eq(invoices.tenantId, tenantId)).orderBy(desc(invoices.createdAt));
}

/** The provider every invoice is raised and settled through. Manual (invoice +
 *  payment proof + admin verification) is the only one; a card provider plugs
 *  in here. */
export function billingProvider(): BillingProvider {
  return new ManualBillingProvider();
}

/**
 * What buying a plan means for THIS tenant, today:
 *
 *   new        no paid period is running (trial, lapsed, Free): starts now.
 *   renewal    the same plan, period still running: appended to its end.
 *   upgrade    a dearer plan, period still running: starts now, and the unused
 *              part of what was paid for the current period is credited.
 *   downgrade  a cheaper plan, period still running: paid now, takes effect
 *              when the current period ends. No refund, no credit.
 */
export type PlanChangeKind = "new" | "renewal" | "upgrade" | "downgrade";

export type PlanQuote = {
  kind: PlanChangeKind;
  currency: string;
  term: BillingTermKey;
  termMonths: number;
  /** The term's full price. */
  gross: string;
  /** Unused paid time on the current plan, carried over. "0.00" unless an upgrade. */
  credit: string;
  /** What the invoice asks for: gross − credit, never below zero. */
  amount: string;
  /** When the new plan (or the extra term) begins. */
  startsAt: Date;
};

function changeKind(sub: Subscription, planId: string, currentMinor: number, targetMinor: number, now: Date): PlanChangeKind {
  const running = sub.status === "active" && sub.currentPeriodEnd !== null && sub.currentPeriodEnd > now;
  if (!running) return "new";
  if (sub.planId === planId) return "renewal";
  return targetMinor < currentMinor ? "downgrade" : "upgrade";
}

/** Monthly price of a plan in a currency, in minor units; 0 when it has none. */
async function monthlyMinor(planId: string, currency: string): Promise<number> {
  const [row] = await db.select({ priceMonthly: planPrices.priceMonthly }).from(planPrices)
    .where(and(eq(planPrices.planId, planId), eq(planPrices.currency, currency))).limit(1);
  return row ? toMinorUnits(row.priceMonthly) : 0;
}

/**
 * The unused part of what the tenant has paid for, in minor units: for every
 * paid invoice in this currency whose period has not finished, its full value
 * (amount + the credit that was itself carried into it) times the share of the
 * period still to run. Pro rata by time, rounded DOWN, in BigInt — a credit
 * must never exceed what was actually paid.
 */
async function unusedPaidMinor(tenantId: string, currency: string, now: Date): Promise<number> {
  const paid = await db.select().from(invoices).where(and(
    eq(invoices.tenantId, tenantId), eq(invoices.status, "paid"), eq(invoices.currency, currency),
    isNotNull(invoices.periodStart), gt(invoices.periodEnd, now),
  ));
  let total = BigInt(0);
  for (const inv of paid) {
    const start = inv.periodStart!.getTime();
    const end = inv.periodEnd!.getTime();
    if (end <= start) continue; // a superseded invoice: its period was closed
    const remaining = end - Math.max(now.getTime(), start);
    const value = BigInt(toMinorUnits(inv.amount) + toMinorUnits(inv.credit));
    total += (value * BigInt(remaining)) / BigInt(end - start);
  }
  return Number(total);
}

/**
 * Prices a plan change without raising anything — what the upgrade screen
 * shows and exactly what `createPlanInvoice` then invoices.
 *
 * Throws PlanPriceUnavailableError (no price in the tenant's currency),
 * PlanPriceProvisionalError (the price is not confirmed: the tenant asks for
 * the plan instead of invoicing itself) or PlanChangeScheduledError (a
 * downgrade is already waiting; only an upgrade may replace it).
 */
export async function quotePlanChange(
  tenantId: string,
  planId: string,
  termKey: BillingTermKey,
  now: Date = new Date(),
): Promise<PlanQuote> {
  const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)).limit(1);
  if (!sub) throw new Error("No subscription");
  const [tenant] = await db.select({ currency: tenants.currency }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) throw new Error("Unknown tenant");
  const term = billingTerm(termKey);
  const price = await getPlanPrice(planId, tenant.currency);
  if (price.provisional) throw new PlanPriceProvisionalError(planId, price.currency);

  const targetMinor = toMinorUnits(price.priceMonthly);
  const kind = changeKind(sub, planId, await monthlyMinor(sub.planId, tenant.currency), targetMinor, now);
  if (sub.pendingPlanId && sub.currentPeriodEnd && kind !== "upgrade") throw new PlanChangeScheduledError(sub.currentPeriodEnd);

  const grossMinor = termTotal(price.priceMonthly, term.months, term.discountBps) * 100;
  const creditMinor = kind === "upgrade" ? Math.min(grossMinor, await unusedPaidMinor(tenantId, price.currency, now)) : 0;
  return {
    kind, currency: price.currency, term: term.key, termMonths: term.months,
    gross: minorToMoney(grossMinor),
    credit: minorToMoney(creditMinor),
    amount: minorToMoney(grossMinor - creditMinor),
    startsAt: kind === "renewal" || kind === "downgrade" ? sub.currentPeriodEnd! : now,
  };
}

export type CreatePlanInvoiceOptions = {
  /** Billing term; one month when omitted (an admin-raised or legacy invoice). */
  term?: BillingTermKey;
  audit?: AuditActorInput;
  provider?: BillingProvider;
  now?: Date;
};

/** Open a new invoice for one term of a plan against the tenant's subscription.
 *
 * The amount comes from `quotePlanChange`: the plan's monthly price IN THE
 * TENANT'S CURRENCY times the term, less the term's discount — the same
 * `termTotal` the pricing page renders from — and, on an upgrade, less the
 * unused paid time of the current period. The credit is fixed when the invoice
 * is raised, so the figure the tenant is shown is the figure it pays.
 *
 * An upgrade the credit covers in full needs no payment: it is settled on the
 * spot (method `credit`) rather than left as a zero invoice awaiting "proof".
 *
 * The `subscribeToPlanAction` pre-check (list-then-create) is racy under
 * concurrent double-submit, so this is backstopped by a partial unique index
 * (invoices_one_outstanding_per_tenant, see ./schema.ts) that allows at most
 * one open/pending_verification invoice per tenant. A violation here means
 * another request won the race — surface it as the same domain error the
 * pre-check would have thrown. */
export async function createPlanInvoice(tenantId: string, planId: string, opts: CreatePlanInvoiceOptions = {}): Promise<Invoice> {
  const [plan] = await db.select().from(plans).where(eq(plans.id, planId)).limit(1);
  if (!plan) throw new Error("Unknown plan");
  const [sub] = await db.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)).limit(1);
  if (!sub) throw new Error("No subscription");
  const now = opts.now ?? new Date();
  const quote = await quotePlanChange(tenantId, planId, opts.term ?? "monthly", now);
  const provider = opts.provider ?? billingProvider();
  let created: Invoice;
  try {
    created = await provider.createInvoice({
      tenantId, subscriptionId: sub.id, planId: plan.id,
      amount: quote.amount, credit: quote.credit,
      currency: quote.currency, term: quote.term, termMonths: quote.termMonths,
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new OutstandingInvoiceExistsError();
    throw err;
  }
  const audit = opts.audit;
  // invoices has no RLS; the withTenant wrap is for the audit insert's app.tenant_id.
  return withTenant(tenantId, async (tx) => {
    await recordAuditEvent(
      auditContext(tenantId, audit),
      {
        action: "billing.invoice_created", entityType: "invoice", entityId: created.id,
        summary: `Invoice raised: ${plan.name}, ${quote.term} — ${created.amount} ${created.currency}`,
        metadata: {
          planKey: plan.key, term: quote.term, termMonths: quote.termMonths, kind: quote.kind,
          gross: quote.gross, credit: quote.credit, amount: created.amount, currency: created.currency,
          provider: provider.name, roleKey: audit?.roleKey ?? null,
        },
        actorType: audit?.actorType,
      },
      tx,
    );
    if (toMinorUnits(created.amount) > 0) return created;
    const [locked] = await tx.select().from(invoices).where(eq(invoices.id, created.id)).limit(1).for("update");
    return settleInTx(tx, locked, { method: "credit", audit, provider, now });
  });
}

/** The tenant withdraws an invoice it has not paid yet — open → void — so a
 *  wrong plan or term is not a dead end. An invoice with proof submitted is in
 *  an admin's hands and cannot be withdrawn here. */
export async function cancelInvoice(tenantId: string, invoiceId: string, audit?: AuditActorInput): Promise<Invoice> {
  return withTenant(tenantId, async (tx) => {
    const [inv] = await tx.update(invoices)
      .set({ status: "void" })
      .where(and(eq(invoices.id, invoiceId), eq(invoices.tenantId, tenantId), eq(invoices.status, "open")))
      .returning();
    if (!inv) throw new PaymentAlreadyResolvedError();
    await recordAuditEvent(
      auditContext(tenantId, audit),
      { action: "billing.invoice_canceled", entityType: "invoice", entityId: inv.id,
        summary: `Invoice canceled before payment — ${inv.amount} ${inv.currency}`,
        metadata: { amount: inv.amount, currency: inv.currency, term: inv.term, roleKey: audit?.roleKey ?? null },
        actorType: audit?.actorType },
      tx,
    );
    return inv;
  });
}

/** Tenant submits payment proof (reference and/or screenshot) — open → pending_verification. */
export async function submitInvoiceProof(
  tenantId: string,
  invoiceId: string,
  proof: { reference: string | null; screenshotUrl: string | null },
  audit?: AuditActorInput,
): Promise<Invoice> {
  // Sanitize before the empty-check: a javascript:/data: screenshotUrl sanitizes to
  // null, so a submission with no reference and only such a URL is correctly
  // treated as "no proof" rather than silently persisted as stored XSS.
  const screenshotUrl = sanitizeHttpUrl(proof.screenshotUrl);
  if (!proof.reference?.trim() && !screenshotUrl) {
    throw new InvalidProofError();
  }
  return withTenant(tenantId, async (tx) => {
    const [inv] = await tx.update(invoices)
      // proof_submitted_at starts the wait for verification, during which the
      // overdue clock is paused (see subscription/entitled.ts).
      .set({ status: "pending_verification", paymentReference: proof.reference, paymentProofUrl: screenshotUrl, proofSubmittedAt: new Date() })
      .where(and(eq(invoices.id, invoiceId), eq(invoices.tenantId, tenantId), eq(invoices.status, "open")))
      .returning();
    if (!inv) throw new PaymentAlreadyResolvedError();
    await recordAuditEvent(
      auditContext(tenantId, audit),
      { action: "billing.invoice_proof_submitted", entityType: "invoice", entityId: inv.id,
        summary: `Payment proof submitted — ${inv.amount} ${inv.currency}`,
        metadata: { hasReference: Boolean(proof.reference?.trim()), hasScreenshot: screenshotUrl !== null, roleKey: audit?.roleKey ?? null },
        actorType: audit?.actorType },
      tx,
    );
    return inv;
  });
}

type SettleOptions = { method: string; markedBy?: string; audit?: AuditActorInput; provider?: BillingProvider; now?: Date };

/**
 * Everything "paid" means, on ONE transaction: the provider marks the invoice
 * paid, the subscription moves (activated now, extended, or a downgrade
 * scheduled), the invoice is stamped with the period it bought, any invoice it
 * supersedes stops covering, and the audit event is written. If any of it
 * fails, none of it happened — an invoice can no longer be `paid` beside a
 * subscription that was never activated.
 *
 * `inv` must have been read FOR UPDATE on `tx` by the caller, which is also
 * where its status is checked.
 */
async function settleInTx(tx: Tx, inv: Invoice, opts: SettleOptions): Promise<Invoice> {
  const provider = opts.provider ?? billingProvider();
  const now = opts.now ?? new Date();
  const paid = await provider.settleInvoice(inv.id, opts.method, opts.markedBy, tx);

  let period: ActivatedPeriod | null = null;
  let kind: PlanChangeKind | null = null;
  // Only plan invoices (created via createPlanInvoice) carry a planId. An
  // invoice raised through the generic BillingProvider interface has no plan to
  // activate.
  if (paid.planId) {
    const [sub] = await tx.select().from(subscriptions).where(eq(subscriptions.tenantId, paid.tenantId)).limit(1).for("update");
    if (!sub) throw new Error("No subscription");
    kind = changeKind(sub, paid.planId, await monthlyMinor(sub.planId, paid.currency), await monthlyMinor(paid.planId, paid.currency), now);
    period = kind === "downgrade"
      ? await scheduleDowngradeInTx(tx, paid.tenantId, paid.planId, opts.audit, { termMonths: paid.termMonths })
      : await activateSubscriptionInTx(tx, paid.tenantId, paid.planId, opts.audit, { termMonths: paid.termMonths, now });
    if (kind !== "downgrade") {
      // An invoice this one supersedes (a plan change mid-term) stops covering
      // the moment the new period starts; a renewal starts where the old one
      // ends, so nothing is cut short. Without this an upgrade would count
      // twice in MRR — and its unused time, already credited, twice in a later
      // credit.
      await tx.update(invoices)
        .set({ periodEnd: period.periodStart })
        .where(and(
          eq(invoices.tenantId, paid.tenantId), eq(invoices.status, "paid"),
          ne(invoices.id, paid.id), gt(invoices.periodEnd, period.periodStart),
        ));
    }
  }

  const [stamped] = period
    // The period this payment bought. Platform MRR reads it as history.
    ? await tx.update(invoices).set({ periodStart: period.periodStart, periodEnd: period.periodEnd })
        .where(eq(invoices.id, paid.id)).returning()
    : [paid];
  await recordAuditEvent(
    auditContext(paid.tenantId, opts.audit),
    { action: "billing.invoice_paid", entityType: "invoice", entityId: paid.id,
      summary: `Invoice paid (${opts.method}) — ${paid.amount} ${paid.currency}`,
      metadata: {
        method: opts.method, provider: provider.name, amount: paid.amount, credit: paid.credit, currency: paid.currency,
        termMonths: paid.termMonths, kind,
        periodStart: period?.periodStart.toISOString() ?? null, periodEnd: period?.periodEnd.toISOString() ?? null,
        roleKey: opts.audit?.roleKey ?? null,
      },
      actorType: opts.audit?.actorType },
    tx,
  );
  return stamped;
}

/** Admin confirms proof — pending_verification → paid, and the subscription
 *  follows, in one transaction (see settleInTx). */
export async function confirmInvoice(
  tenantId: string,
  invoiceId: string,
  adminUserId: string,
  opts: { provider?: BillingProvider; now?: Date } = {},
): Promise<Invoice> {
  return withTenant(tenantId, async (tx) => {
    const [inv] = await tx.select().from(invoices)
      .where(and(eq(invoices.id, invoiceId), eq(invoices.tenantId, tenantId)))
      .limit(1).for("update");
    if (!inv || inv.status !== "pending_verification") throw new PaymentAlreadyResolvedError();
    return settleInTx(tx, inv, { method: "manual", markedBy: adminUserId, audit: adminActor(adminUserId), ...opts });
  });
}

/**
 * Admin override, on the caller's transaction: the tenant's newest OPEN invoice
 * is settled without payment proof (method `admin`). Returns null when there is
 * no open invoice. Used by the admin console's "mark paid".
 */
export async function settleNewestOpenInvoiceInTx(tx: Tx, tenantId: string, adminUserId: string): Promise<Invoice | null> {
  const [inv] = await tx.select().from(invoices)
    .where(and(eq(invoices.tenantId, tenantId), eq(invoices.status, "open")))
    .orderBy(desc(invoices.createdAt))
    .limit(1).for("update");
  if (!inv) return null;
  return settleInTx(tx, inv, { method: "admin", markedBy: adminUserId, audit: adminActor(adminUserId) });
}

/**
 * Admin rejects proof — pending_verification → void.
 *
 * The overdue path, paused while the proof was pending, RESUMES FROM THIS
 * DECISION: the subscription's dunning anchor moves so the tenant has exactly
 * the grace it had left when it submitted (resumedDunningAnchor), and the owner
 * is told the payment was not confirmed and until when the plan is kept.
 */
export async function rejectInvoice(tenantId: string, invoiceId: string, adminUserId?: string, now: Date = new Date()): Promise<Invoice> {
  return withTenant(tenantId, async (tx) => {
    const [inv] = await tx.update(invoices)
      .set({ status: "void" })
      .where(and(eq(invoices.id, invoiceId), eq(invoices.tenantId, tenantId), eq(invoices.status, "pending_verification")))
      .returning();
    if (!inv) throw new PaymentAlreadyResolvedError();

    const [sub] = await tx.select().from(subscriptions).where(eq(subscriptions.tenantId, tenantId)).limit(1).for("update");
    const anchor = sub ? resumedDunningAnchor(sub, inv.proofSubmittedAt, now) : null;
    const resumed = sub && anchor ? { ...sub, dunningAnchorAt: anchor } : sub;
    if (sub && anchor) {
      await tx.update(subscriptions).set({ dunningAnchorAt: anchor }).where(eq(subscriptions.id, sub.id));
    }
    const keptUntil = resumed ? lapsesAt(resumed) : null;

    const audit = adminActor(adminUserId);
    await recordAuditEvent(
      auditContext(tenantId, audit),
      { action: "billing.invoice_rejected", entityType: "invoice", entityId: inv.id,
        summary: `Payment proof rejected — ${inv.amount} ${inv.currency}`,
        metadata: { amount: inv.amount, currency: inv.currency, dunningAnchorAt: anchor?.toISOString() ?? null, roleKey: audit?.roleKey ?? null },
        actorType: audit?.actorType ?? "system" },
      tx,
    );
    const consequence = keptUntil && keptUntil > now
      ? `Your current plan is kept until ${keptUntil.toISOString().slice(0, 10)}.`
      : "Nothing has changed on your plan.";
    await notify({ tenantId }, {
      type: "system_alert", severity: "warning",
      title: "We could not confirm your payment",
      body: `The payment reference you sent for ${inv.amount} ${inv.currency} could not be confirmed, so that invoice was closed. ${consequence} You can raise a new invoice in Settings → Billing.`,
      entityType: "invoice", entityId: inv.id,
      targets: [{ role: "owner" }], channels: ["in_app", "email"],
      emailTemplate: "billing_notice",
      emailPayload: {
        Invoice: `${inv.amount} ${inv.currency}`,
        Details: `The payment reference you sent could not be confirmed, so the invoice was closed. ${consequence}`,
        "What to do": "Open Settings → Billing in your dashboard to raise a new invoice and send the correct reference.",
      },
    }, tx);
    return inv;
  });
}

/** Platform admin queue — invoices awaiting proof verification across all tenants, newest first. */
export async function listInvoicesPendingVerification() {
  return db.select({
    id: invoices.id, tenantId: invoices.tenantId, amount: invoices.amount, currency: invoices.currency,
    reference: invoices.paymentReference, proofUrl: invoices.paymentProofUrl, createdAt: invoices.createdAt,
    tenantName: tenants.name,
  }).from(invoices).innerJoin(tenants, eq(tenants.id, invoices.tenantId))
    .where(eq(invoices.status, "pending_verification")).orderBy(desc(invoices.createdAt));
}
