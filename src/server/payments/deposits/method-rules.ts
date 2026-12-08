import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { DomainError, type Locale } from "@/shared/errors";
import { paymentMethodEnum, type OrderPaymentMethod } from "@/server/ordering/schema";
import type { PaymentMethodRule } from "@/lib/order-totals";
import { paymentMethodRules, type PaymentMethodRuleRow } from "./schema";
import { isFiscalEnabled } from "@/server/fiscal/enqueue";

/**
 * Payment-method fees and discounts (#232, design §7). Owner-set from Settings
 * → Deposits & payment rules (`payments:manage`, checked at the action), each
 * change audited. `placeOrder` reads the rule of the order's method.
 */

export class PaymentMethodRuleInvalidError extends DomainError {
  readonly code = "payment_method_rule_invalid";
  constructor(readonly field: "method" | "kind" | "value") {
    super(`Invalid payment method rule: ${field}`);
    this.name = "PaymentMethodRuleInvalidError";
  }
  messageFor(locale: Locale): string {
    const en = { method: "Choose a payment method.", kind: "Choose a fee or a discount, fixed or a percentage.", value: "Enter a positive amount (a percentage must be below 100) with at most two decimals." }[this.field];
    const ar = { method: "اختر طريقة دفع.", kind: "اختر رسوماً أو خصماً، مبلغاً ثابتاً أو نسبة.", value: "أدخل مبلغاً موجباً (النسبة أقل من 100) بخانتين عشريتين على الأكثر." }[this.field];
    return locale === "ar" ? ar : en;
  }
}

/**
 * #232 review, decision 5: whether a payment-method FEE may sit outside the VAT
 * base (as the delivery fee does) is not confirmed — a fee for a service may be
 * taxable (design §9.4). Until a tax adviser confirms it, a store filing ETA
 * e-receipts cannot enable a fee. Discounts lower the taxable base like any
 * other discount and stay allowed.
 */
export class PaymentFeeBlockedByFiscalError extends DomainError {
  readonly code = "payment_fee_blocked_by_fiscal";
  constructor() {
    super("A payment-method fee cannot be enabled while ETA e-receipts are active");
    this.name = "PaymentFeeBlockedByFiscalError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "لا يمكن تفعيل رسوم على طريقة الدفع بينما الإيصالات الإلكترونية (ETA) مفعّلة لمتجرك، حتى يؤكد مستشار ضريبي معاملتها في ضريبة القيمة المضافة. الخصومات مسموحة."
      : "A payment-method fee can't be turned on while your store files ETA e-receipts, until a tax adviser confirms how VAT applies to it. Discounts are still allowed.";
  }
}

export type PaymentMethodRuleInput = { method: string; kind: string; valueType: string; value: string };
export type StoredMethodRule = PaymentMethodRule & { method: OrderPaymentMethod };

const AMOUNT_RE = /^\d+(?:\.\d{1,2})?$/;

function toRule(row: PaymentMethodRuleRow): StoredMethodRule {
  return { method: row.method, kind: row.kind as PaymentMethodRule["kind"], valueType: row.valueType as PaymentMethodRule["valueType"], value: Number(row.value) };
}

export function normalizeMethodRule(input: PaymentMethodRuleInput): { method: OrderPaymentMethod; kind: "fee" | "discount"; valueType: "fixed" | "percent"; value: string } {
  const method = paymentMethodEnum.enumValues.find((m) => m === input.method);
  if (!method) throw new PaymentMethodRuleInvalidError("method");
  if ((input.kind !== "fee" && input.kind !== "discount") || (input.valueType !== "fixed" && input.valueType !== "percent")) throw new PaymentMethodRuleInvalidError("kind");
  const raw = input.value?.trim() ?? "";
  if (!AMOUNT_RE.test(raw) || !(Number(raw) > 0) || (input.valueType === "percent" && Number(raw) >= 100)) throw new PaymentMethodRuleInvalidError("value");
  return { method, kind: input.kind, valueType: input.valueType, value: Number(raw).toFixed(2) };
}

export async function listPaymentMethodRules(tenantId: string): Promise<StoredMethodRule[]> {
  const rows = await withTenant(tenantId, (tx) => tx.select().from(paymentMethodRules).where(and(eq(paymentMethodRules.tenantId, tenantId), eq(paymentMethodRules.enabled, true))));
  return rows.map(toRule);
}

/**
 * The rules a shopper is charged at checkout: every enabled rule, except that
 * a fee is dropped while the store files ETA e-receipts (decision 5 — a fee
 * saved before activation is not charged either). The checkout page shows
 * these; `placeOrder` applies the same through `getPaymentMethodRule`.
 */
export async function checkoutPaymentMethodRules(tenantId: string): Promise<StoredMethodRule[]> {
  const rules = await listPaymentMethodRules(tenantId);
  if (!rules.some((r) => r.kind === "fee") || !(await isFiscalEnabled(tenantId))) return rules;
  return rules.filter((r) => r.kind !== "fee");
}

/** The rule for one method, or null — what `placeOrder` applies (a fee not while ETA is active). */
export async function getPaymentMethodRule(tenantId: string, method: OrderPaymentMethod): Promise<PaymentMethodRule | null> {
  const [row] = await withTenant(tenantId, (tx) => tx.select().from(paymentMethodRules)
    .where(and(eq(paymentMethodRules.tenantId, tenantId), eq(paymentMethodRules.method, method), eq(paymentMethodRules.enabled, true))).limit(1));
  if (!row) return null;
  const { kind, valueType, value } = toRule(row);
  if (kind === "fee" && (await isFiscalEnabled(tenantId))) return null;
  return { kind, valueType, value };
}

export async function savePaymentMethodRule(
  actor: { tenantId: string; userId: string; fingerprint?: AuditFingerprint },
  input: PaymentMethodRuleInput,
): Promise<void> {
  const next = normalizeMethodRule(input);
  if (next.kind === "fee" && (await isFiscalEnabled(actor.tenantId))) throw new PaymentFeeBlockedByFiscalError();
  await withTenant(actor.tenantId, async (tx) => {
    const [existing] = await tx.select().from(paymentMethodRules)
      .where(and(eq(paymentMethodRules.tenantId, actor.tenantId), eq(paymentMethodRules.method, next.method))).for("update").limit(1);
    const values = { kind: next.kind, valueType: next.valueType, value: next.value, enabled: true, updatedByUserId: actor.userId, updatedAt: new Date() };
    if (existing) await tx.update(paymentMethodRules).set(values).where(eq(paymentMethodRules.id, existing.id));
    else await tx.insert(paymentMethodRules).values({ tenantId: actor.tenantId, method: next.method, ...values });
    await recordAuditEvent(
      { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
      {
        action: "payment.method_rule_updated", entityType: "payment_method_rule", entityId: next.method,
        summary: `${next.kind === "fee" ? "Fee" : "Discount"} for ${next.method}: ${next.value}${next.valueType === "percent" ? "%" : ""}`,
        metadata: { method: next.method, before: existing ? { kind: existing.kind, valueType: existing.valueType, value: existing.value, enabled: existing.enabled } : null, after: { kind: next.kind, valueType: next.valueType, value: next.value } },
        actorType: "user",
      },
      tx,
    );
  });
}

export async function removePaymentMethodRule(actor: { tenantId: string; userId: string; fingerprint?: AuditFingerprint }, method: string): Promise<void> {
  const m = paymentMethodEnum.enumValues.find((x) => x === method);
  if (!m) throw new PaymentMethodRuleInvalidError("method");
  await withTenant(actor.tenantId, async (tx) => {
    const [removed] = await tx.delete(paymentMethodRules)
      .where(and(eq(paymentMethodRules.tenantId, actor.tenantId), eq(paymentMethodRules.method, m))).returning();
    if (!removed) return;
    await recordAuditEvent(
      { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
      {
        action: "payment.method_rule_removed", entityType: "payment_method_rule", entityId: m,
        summary: `Payment rule for ${m} removed`,
        metadata: { method: m, before: { kind: removed.kind, valueType: removed.valueType, value: removed.value } },
        actorType: "user",
      },
      tx,
    );
  });
}
