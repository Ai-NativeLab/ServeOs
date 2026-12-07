import { and, count, desc, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { getTenantById } from "@/server/tenancy";
import { orders } from "@/server/ordering/schema";
import { paymentAttempts } from "./schema";
import { loadTenantGateway } from "./config";
import { toMinorUnits } from "./minor-units";
import { isAllowedCheckoutUrl } from "./paymob";
import { gatewayWebhookUrl, orderReturnUrl } from "./urls";
import { GatewayNotConnectedError, GatewayPaymentStartError, PaymentNotStartableError } from "./errors";
import { DomainError, type Locale } from "@/shared/errors";
import type { GatewayMethod, GatewayProvider } from "./types";
import { attemptInFlight, GATEWAY_WINDOW_MARGIN_MS, MIN_GATEWAY_WINDOW_MS } from "./timing";
import { amountDueUpFront } from "@/lib/deposit";

/**
 * Sends the shopper to pay for ONE order: on first checkout and on every retry
 * (addendum §A5). Each call creates a new attempt and a new gateway intention.
 *
 * THE AMOUNT IS THE ORDER'S STORED TOTAL — what `placeOrder` computed with
 * `computeOrderTotals` and wrote to `orders.total` — or, for a deposit order
 * (#232), its stored `deposit_amount` (`amountDueUpFront`). Nothing the
 * browser sends reaches it.
 */

export const MAX_PAYMENT_ATTEMPTS = 5;

/** A start younger than this with no gateway answer yet is another tab's, still in progress (the transport times out at 15s). */
export const START_IN_PROGRESS_MS = 30_000;

export class PayerEmailRequiredError extends DomainError {
  readonly code = "payer_email_required";
  constructor() { super("A valid email is required to pay online"); this.name = "PayerEmailRequiredError"; }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "أدخل بريداً إلكترونياً صحيحاً — تطلبه Paymob للدفع بالبطاقة أو المحفظة"
      : "Enter a valid email address — Paymob needs one to pay by card or wallet";
  }
}

/** The same loose shape check checkout uses for the fiscal email. */
export function isPayerEmail(v: unknown): v is string {
  return typeof v === "string" && v.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(v.trim());
}

function splitName(full: string): { firstName: string; lastName: string } {
  const parts = full.trim().split(/\s+/).filter(Boolean);
  const firstName = (parts[0] ?? "Customer").slice(0, 50);
  // Paymob marks last_name required; a single-word name repeats as both.
  const lastName = (parts.slice(1).join(" ") || firstName).slice(0, 50);
  return { firstName, lastName };
}

export type StartPaymentResult = { checkoutUrl: string; attemptId: string };

export async function startOrderPayment(
  tenantId: string,
  input: {
    orderId: string; payerEmail?: string | null; now?: Date; fingerprint?: AuditFingerprint;
    /** The owner's verified preview of a TEST-mode gateway (`./preview`). Never set for a shopper. */
    preview?: boolean;
  },
): Promise<StartPaymentResult> {
  const now = input.now ?? new Date();
  // Outside any transaction: both read through their own connection.
  const [tenant, conn] = await Promise.all([getTenantById(tenantId), loadTenantGateway(tenantId)]);
  if (!tenant) throw new GatewayNotConnectedError();
  if (!conn) throw new GatewayNotConnectedError();
  const provider = conn.config.provider as GatewayProvider;

  // 1. Validate and reserve the attempt, with the order row locked so two
  //    retries from two tabs cannot both pass the attempt cap.
  const prepared = await withTenant(tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, input.orderId)).for("update").limit(1);
    if (!order) throw new PaymentNotStartableError("not_gateway");
    if (order.paymentMethod !== "card" && order.paymentMethod !== "wallet") throw new PaymentNotStartableError("not_gateway");
    if (order.paymentStatus !== "unpaid") throw new PaymentNotStartableError("paid");
    if (order.status === "cancelled" || order.status === "rejected") {
      throw new PaymentNotStartableError(order.cancelReason === "payment_expired" ? "expired" : "cancelled");
    }
    if (!order.paymentDueAt || order.paymentDueAt.getTime() <= now.getTime()) throw new PaymentNotStartableError("expired");
    // #49 review: the gateway's window closes strictly before our deadline, so
    // the gateway stops taking a payment before we stop waiting for one.
    const windowMs = Math.floor((order.paymentDueAt.getTime() - now.getTime() - GATEWAY_WINDOW_MARGIN_MS) / 1000) * 1000;
    if (windowMs < MIN_GATEWAY_WINDOW_MS) throw new PaymentNotStartableError("expired");

    // #49 review: two tabs, one payable session. An open attempt for the same
    // order, amount and mode whose gateway window still has time is returned
    // as it is; one whose start is still talking to the gateway (another tab,
    // seconds ago) is waited for rather than doubled.
    const mode = conn.config.mode === "live" ? "live" : "test";
    const amountNow = toMinorUnits(amountDueUpFront(order));
    const [open] = await tx.select().from(paymentAttempts)
      .where(and(eq(paymentAttempts.orderId, order.id), eq(paymentAttempts.status, "created")))
      .orderBy(desc(paymentAttempts.createdAt)).limit(1);
    if (open && open.amountMinor === amountNow && open.currency === tenant.currency && open.mode === mode) {
      if (open.checkoutUrl && open.expiresAt && open.expiresAt.getTime() - now.getTime() >= MIN_GATEWAY_WINDOW_MS) {
        return { reuse: { checkoutUrl: open.checkoutUrl, attemptId: open.id } } as const;
      }
      if (!open.checkoutUrl && !open.gatewayOrderId && now.getTime() - open.createdAt.getTime() < START_IN_PROGRESS_MS) {
        throw new PaymentNotStartableError("starting");
      }
    }

    const [{ n }] = await tx.select({ n: count() }).from(paymentAttempts).where(eq(paymentAttempts.orderId, order.id));
    if (Number(n) >= MAX_PAYMENT_ATTEMPTS) throw new PaymentNotStartableError("too_many_attempts");

    // #49 review: a TEST-mode gateway takes test money, so it is only for the
    // owner's preview — this request carries one, or the order was placed as
    // one (its earlier attempts were test-mode, which no shopper can create).
    if (conn.config.mode !== "live" && !input.preview) {
      const [testAttempt] = await tx.select({ id: paymentAttempts.id }).from(paymentAttempts)
        .where(and(eq(paymentAttempts.orderId, order.id), eq(paymentAttempts.mode, "test"))).limit(1);
      if (!testAttempt) throw new PaymentNotStartableError("test_mode");
    }

    let payerEmail = input.payerEmail?.trim() || null;
    if (!payerEmail) {
      const [last] = await tx.select({ payerEmail: paymentAttempts.payerEmail }).from(paymentAttempts)
        .where(eq(paymentAttempts.orderId, order.id)).orderBy(desc(paymentAttempts.createdAt)).limit(1);
      payerEmail = last?.payerEmail ?? null;
    }
    if (!isPayerEmail(payerEmail)) throw new PayerEmailRequiredError();

    const amount = amountDueUpFront(order);
    const amountMinor = toMinorUnits(amount);
    const [attempt] = await tx.insert(paymentAttempts).values({
      tenantId, orderId: order.id, provider, method: order.paymentMethod, mode: conn.config.mode === "live" ? "live" : "test",
      amount, amountMinor, currency: tenant.currency, payerEmail,
      expiresAt: new Date(now.getTime() + windowMs),
    }).returning();
    return { reuse: null, order, attempt, amountMinor, payerEmail, windowMs };
  });

  if (prepared.reuse) return prepared.reuse;
  const { order, attempt, amountMinor, payerEmail, windowMs } = prepared;
  const method = order.paymentMethod as GatewayMethod;

  // 2. The network call — outside every transaction, so a slow gateway never
  //    holds a pool connection or the order lock.
  let checkoutUrl: string | null = null;
  let gatewayOrderId: string | null = null;
  let intentionId: string | null = null;
  let failure: GatewayPaymentStartError | null = null;
  try {
    const created = await conn.gateway.createPayment({
      reference: attempt.id,
      amountMinor,
      currency: tenant.currency,
      method,
      payer: { ...splitName(order.customerName), email: payerEmail, phone: order.customerPhone },
      // One line for the whole order: Paymob requires items to sum to the
      // amount, and per-line VAT/discount/delivery rounding must never make a
      // payment fail to start.
      items: [{ name: order.depositAmount !== null ? `Deposit for order #${order.orderNumber}` : `Order #${order.orderNumber}`, amountMinor, quantity: 1 }],
      notificationUrl: gatewayWebhookUrl(provider),
      returnUrl: orderReturnUrl(tenant.slug, order.statusToken),
      expiresInSeconds: windowMs / 1000,
    });
    if (provider === "paymob" && !isAllowedCheckoutUrl(created.checkoutUrl)) throw new GatewayPaymentStartError("unknown", "unexpected_checkout_host");
    checkoutUrl = created.checkoutUrl;
    gatewayOrderId = created.gatewayOrderId;
    intentionId = created.intentionId;
  } catch (e) {
    failure = e instanceof GatewayPaymentStartError ? e : new GatewayPaymentStartError("unknown", "unexpected_error");
  }

  // 3. Record what happened to the attempt.
  await withTenant(tenantId, async (tx) => {
    await tx.update(paymentAttempts)
      .set(failure
        ? { status: "start_failed", failureReason: `${failure.outcome}:${failure.detail}`.slice(0, 120), updatedAt: new Date() }
        : { gatewayOrderId, intentionId, checkoutUrl, updatedAt: new Date() })
      .where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "created")));
    await recordAuditEvent(
      { tenantId, branchId: order.branchId, actorUserId: null, fingerprint: input.fingerprint ?? emptyFingerprint() },
      {
        action: failure ? "payment.gateway_start_failed" : "payment.gateway_started",
        entityType: "order", entityId: order.id,
        summary: failure
          ? `Online payment could not start for order #${order.orderNumber} (${failure.outcome})`
          : `Shopper sent to ${provider} to pay order #${order.orderNumber}`,
        metadata: { attemptId: attempt.id, provider, method, amount: attempt.amount, gatewayOrderId, ...(order.depositAmount !== null ? { deposit: true } : {}), ...(failure ? { outcome: failure.outcome } : {}) },
        actorType: "customer",
      },
      tx,
    );
  });

  if (failure) throw failure;
  return { checkoutUrl: checkoutUrl as string, attemptId: attempt.id };
}

/**
 * How long after sending the shopper to the gateway the order page assumes the
 * payment may still be in flight (the shopper just came back; the webhook may
 * be seconds behind). During it the page says "confirming" instead of offering
 * "Pay now", so a shopper who already paid is not invited to pay twice.
 */
export const IN_FLIGHT_MS = 3 * 60_000;

export async function paymentInFlight(tenantId: string, orderId: string, now = new Date()): Promise<boolean> {
  const { last, dueAt } = await withTenant(tenantId, async (tx) => ({
    last: (await tx.select({ status: paymentAttempts.status, createdAt: paymentAttempts.createdAt, expiresAt: paymentAttempts.expiresAt })
      .from(paymentAttempts).where(eq(paymentAttempts.orderId, orderId)).orderBy(desc(paymentAttempts.createdAt)).limit(1))[0],
    dueAt: (await tx.select({ dueAt: orders.paymentDueAt }).from(orders).where(eq(orders.id, orderId)).limit(1))[0]?.dueAt ?? null,
  }));
  if (!last || last.status !== "created") return false;
  if (now.getTime() - last.createdAt.getTime() < IN_FLIGHT_MS) return true;
  // #49 review: past the deadline, "Pay now" can no longer start anything; while
  // a payment may still be landing (grace), the page says "confirming" rather
  // than inviting a payment that would be refused.
  return !!dueAt && dueAt.getTime() <= now.getTime() && attemptInFlight(last, dueAt, now);
}

/**
 * #49 review: whether a payment for this order may be happening at the
 * gateway right now (or was made with its callback not yet here). While it
 * is, the shopper cannot cancel and the order does not expire.
 */
export async function paymentMayBeInProgress(tenantId: string, orderId: string, orderDueAt: Date | null, now = new Date()): Promise<boolean> {
  const open = await withTenant(tenantId, (tx) => tx.select({ status: paymentAttempts.status, expiresAt: paymentAttempts.expiresAt })
    .from(paymentAttempts).where(and(eq(paymentAttempts.orderId, orderId), eq(paymentAttempts.status, "created"))));
  return open.some((a) => attemptInFlight(a, orderDueAt, now));
}
