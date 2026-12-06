import { and, desc, eq, gt, ne } from "drizzle-orm";
import { db } from "@/db/client";
import { invoices, type Invoice } from "./schema";
import { plans, subscriptions } from "@/server/subscription/schema";
import { activateSubscriptionForPlan, getPlanPrice } from "@/server/subscription/service";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditActorInput } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { billingTerm, termAmount, type BillingTermKey } from "@/shared/billing-terms";
import { ManualBillingProvider } from "./manual-provider";
import type { BillingProvider } from "./provider";
import { PaymentAlreadyResolvedError, InvalidProofError } from "@/server/payments/offline";
import { sanitizeHttpUrl } from "@/lib/safe-url";
import { OutstandingInvoiceExistsError } from "./errors";
import { tenants } from "@/server/tenancy/schema";

/** Postgres unique-violation error code. */
const UNIQUE_VIOLATION = "23505";

function isUniqueViolation(err: unknown): boolean {
  if (!err || typeof err !== "object") return false;
  const code = (err as { code?: unknown }).code ?? (err as { cause?: { code?: unknown } }).cause?.code;
  return code === UNIQUE_VIOLATION;
}

/** invoices is a control table (like subscriptions/plans) → plain db, matching ManualBillingProvider. */
export async function listInvoicesForTenant(tenantId: string): Promise<Invoice[]> {
  return db.select().from(invoices).where(eq(invoices.tenantId, tenantId)).orderBy(desc(invoices.createdAt));
}

/** The provider every invoice is raised through. Manual (invoice + payment
 *  proof + admin verification) is the only one; a card provider plugs in here. */
export function billingProvider(): BillingProvider {
  return new ManualBillingProvider();
}

export type CreatePlanInvoiceOptions = {
  /** Billing term; one month when omitted (an admin-raised or legacy invoice). */
  term?: BillingTermKey;
  audit?: AuditActorInput;
  provider?: BillingProvider;
};

/** Open a new invoice for one term of a plan against the tenant's subscription.
 *
 * The amount is the plan's monthly price IN THE TENANT'S CURRENCY times the
 * term, less the term's discount — the same `termAmount` the pricing page
 * renders from, so the invoice cannot disagree with the price shown.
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
  const [tenant] = await db.select({ currency: tenants.currency }).from(tenants).where(eq(tenants.id, tenantId)).limit(1);
  if (!tenant) throw new Error("Unknown tenant");
  const term = billingTerm(opts.term ?? "monthly");
  const price = await getPlanPrice(plan.id, tenant.currency);
  const provider = opts.provider ?? billingProvider();
  let inv: Invoice;
  try {
    inv = await provider.createInvoice({
      tenantId, subscriptionId: sub.id, planId: plan.id,
      amount: termAmount(price.priceMonthly, term.key),
      currency: price.currency, term: term.key, termMonths: term.months,
    });
  } catch (err) {
    if (isUniqueViolation(err)) throw new OutstandingInvoiceExistsError();
    throw err;
  }
  const audit = opts.audit;
  // invoices has no RLS; the withTenant wrap is for the audit insert's app.tenant_id.
  await withTenant(tenantId, (tx) => recordAuditEvent(
    { tenantId, actorUserId: audit?.actorUserId ?? null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
    {
      action: "billing.invoice_created", entityType: "invoice", entityId: inv.id,
      summary: `Invoice raised: ${plan.name}, ${term.key} — ${inv.amount} ${inv.currency}`,
      metadata: { planKey: plan.key, term: term.key, termMonths: term.months, amount: inv.amount, currency: inv.currency, provider: provider.name, roleKey: audit?.roleKey ?? null },
      actorType: audit?.actorType,
    },
    tx,
  ));
  return inv;
}

/** Tenant submits payment proof (reference and/or screenshot) — open → pending_verification. */
export async function submitInvoiceProof(tenantId: string, invoiceId: string, proof: { reference: string | null; screenshotUrl: string | null }): Promise<Invoice> {
  // Sanitize before the empty-check: a javascript:/data: screenshotUrl sanitizes to
  // null, so a submission with no reference and only such a URL is correctly
  // treated as "no proof" rather than silently persisted as stored XSS.
  const screenshotUrl = sanitizeHttpUrl(proof.screenshotUrl);
  if (!proof.reference?.trim() && !screenshotUrl) {
    throw new InvalidProofError();
  }
  const [inv] = await db.update(invoices)
    .set({ status: "pending_verification", paymentReference: proof.reference, paymentProofUrl: screenshotUrl })
    .where(and(eq(invoices.id, invoiceId), eq(invoices.tenantId, tenantId), eq(invoices.status, "open")))
    .returning();
  if (!inv) throw new PaymentAlreadyResolvedError();
  return inv;
}

/**
 * What a paid invoice sets in motion, for every route to "paid" (proof
 * confirmed here, or marked paid from the admin console): the subscription is
 * activated on the invoice's plan for the invoice's term, and the invoice is
 * stamped with the period it bought.
 *
 * Only plan invoices (created via createPlanInvoice) carry a planId. An invoice
 * raised through the generic BillingProvider interface has no plan to activate
 * and is returned untouched.
 */
export async function applyPaidInvoice(inv: Invoice): Promise<Invoice> {
  const tenantId = inv.tenantId;
  if (!inv.planId) return inv;
  const period = await activateSubscriptionForPlan(tenantId, inv.planId, undefined, { termMonths: inv.termMonths });
  // An invoice this one supersedes (a plan change mid-term) stops covering the
  // moment the new period starts; a renewal starts where the old one ends, so
  // nothing is cut short. Without this an upgrade would count twice in MRR.
  await db.update(invoices)
    .set({ periodEnd: period.periodStart })
    .where(and(
      eq(invoices.tenantId, tenantId), eq(invoices.status, "paid"),
      ne(invoices.id, inv.id), gt(invoices.periodEnd, period.periodStart),
    ));
  // Stamp the period this payment bought. Platform MRR reads it as history.
  const [stamped] = await db.update(invoices)
    .set({ periodStart: period.periodStart, periodEnd: period.periodEnd })
    .where(eq(invoices.id, inv.id))
    .returning();
  return stamped;
}

/** Admin confirms proof — pending_verification → paid, then activates the subscription onto the invoice's plan. */
export async function confirmInvoice(tenantId: string, invoiceId: string, adminUserId: string): Promise<Invoice> {
  const [inv] = await db.update(invoices)
    .set({ status: "paid", method: "manual", markedBy: adminUserId, paidAt: new Date() })
    .where(and(eq(invoices.id, invoiceId), eq(invoices.tenantId, tenantId), eq(invoices.status, "pending_verification")))
    .returning();
  if (!inv) throw new PaymentAlreadyResolvedError();
  return applyPaidInvoice(inv);
}

/** Admin rejects proof — pending_verification → void. */
export async function rejectInvoice(tenantId: string, invoiceId: string): Promise<Invoice> {
  const [inv] = await db.update(invoices)
    .set({ status: "void" })
    .where(and(eq(invoices.id, invoiceId), eq(invoices.tenantId, tenantId), eq(invoices.status, "pending_verification")))
    .returning();
  if (!inv) throw new PaymentAlreadyResolvedError();
  return inv;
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
