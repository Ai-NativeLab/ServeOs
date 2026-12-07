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
import { attemptInFlight } from "./timing";

/**
 * Sends the shopper to pay for ONE order: on first checkout and on every retry
 * (addendum §A5). Each call creates a new attempt and a new gateway intention.
 *
 * THE AMOUNT IS THE ORDER'S STORED TOTAL — what `placeOrder` computed with
 * `computeOrderTotals` and wrote to `orders.total`. Nothing the browser sends
 * reaches it.
 */

export const MAX_PAYMENT_ATTEMPTS = 5;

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
  input: { orderId: string; payerEmail?: string | null; now?: Date; fingerprint?: AuditFingerprint },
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

    const [{ n }] = await tx.select({ n: count() }).from(paymentAttempts).where(eq(paymentAttempts.orderId, order.id));
    if (Number(n) >= MAX_PAYMENT_ATTEMPTS) throw new PaymentNotStartableError("too_many_attempts");

    let payerEmail = input.payerEmail?.trim() || null;
    if (!payerEmail) {
      const [last] = await tx.select({ payerEmail: paymentAttempts.payerEmail }).from(paymentAttempts)
        .where(eq(paymentAttempts.orderId, order.id)).orderBy(desc(paymentAttempts.createdAt)).limit(1);
      payerEmail = last?.payerEmail ?? null;
    }
    if (!isPayerEmail(payerEmail)) throw new PayerEmailRequiredError();

    const amountMinor = toMinorUnits(order.total);
    const [attempt] = await tx.insert(paymentAttempts).values({
      tenantId, orderId: order.id, provider, method: order.paymentMethod,
      amount: order.total, amountMinor, currency: tenant.currency, payerEmail,
    }).returning();
    return { order, attempt, amountMinor, payerEmail };
  });

  const { order, attempt, amountMinor, payerEmail } = prepared;
  const method = order.paymentMethod as GatewayMethod;
  const secondsLeft = Math.max(60, Math.floor(((order.paymentDueAt as Date).getTime() - now.getTime()) / 1000));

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
      items: [{ name: `Order #${order.orderNumber}`, amountMinor, quantity: 1 }],
      notificationUrl: gatewayWebhookUrl(provider),
      returnUrl: orderReturnUrl(tenant.slug, order.statusToken),
      expiresInSeconds: secondsLeft,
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
        : { gatewayOrderId, intentionId, updatedAt: new Date() })
      .where(and(eq(paymentAttempts.id, attempt.id), eq(paymentAttempts.status, "created")));
    await recordAuditEvent(
      { tenantId, branchId: order.branchId, actorUserId: null, fingerprint: input.fingerprint ?? emptyFingerprint() },
      {
        action: failure ? "payment.gateway_start_failed" : "payment.gateway_started",
        entityType: "order", entityId: order.id,
        summary: failure
          ? `Online payment could not start for order #${order.orderNumber} (${failure.outcome})`
          : `Shopper sent to ${provider} to pay order #${order.orderNumber}`,
        metadata: { attemptId: attempt.id, provider, method, amount: order.total, gatewayOrderId, ...(failure ? { outcome: failure.outcome } : {}) },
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
  const [last] = await withTenant(tenantId, (tx) => tx.select({ status: paymentAttempts.status, createdAt: paymentAttempts.createdAt })
    .from(paymentAttempts).where(eq(paymentAttempts.orderId, orderId)).orderBy(desc(paymentAttempts.createdAt)).limit(1));
  return !!last && last.status === "created" && now.getTime() - last.createdAt.getTime() < IN_FLIGHT_MS;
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
