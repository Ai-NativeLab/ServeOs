import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { DomainError, type Locale } from "@/shared/errors";
import type { DepositPolicyTerms } from "@/lib/deposit";
import { depositPolicies, type DepositPolicy } from "./schema";

/**
 * A store's deposit policy (#232, design §2). Read by `placeOrder` and the
 * checkout page; written from Settings → Deposits & payment rules by the owner
 * (`payments:manage`, checked at the action), audited with before and after.
 */

export class DepositPolicyInvalidError extends DomainError {
  readonly code = "deposit_policy_invalid";
  constructor(readonly field: "percent" | "minOrderTotal" | "fulfilment") {
    super(`Invalid deposit policy: ${field}`);
    this.name = "DepositPolicyInvalidError";
  }
  messageFor(locale: Locale): string {
    const en = {
      percent: "The deposit must be a whole percentage from 1 to 99.",
      minOrderTotal: "The minimum order total must be a positive amount with at most two decimals.",
      fulfilment: "Choose at least one of pickup or delivery.",
    }[this.field];
    const ar = {
      percent: "يجب أن يكون العربون نسبة مئوية صحيحة من 1 إلى 99.",
      minOrderTotal: "يجب أن يكون الحد الأدنى لإجمالي الطلب مبلغاً موجباً بخانتين عشريتين على الأكثر.",
      fulfilment: "اختر الاستلام أو التوصيل على الأقل.",
    }[this.field];
    return locale === "ar" ? ar : en;
  }
}

export type DepositPolicyInput = {
  enabled: boolean;
  percent: number;
  /** A plain amount ("500", "500.5", "500.50"), or null/"" for every order. */
  minOrderTotal: string | null;
  appliesToPickup: boolean;
  appliesToDelivery: boolean;
};

const AMOUNT_RE = /^\d+(?:\.\d{1,2})?$/;

function toTerms(row: DepositPolicy): DepositPolicyTerms {
  return {
    enabled: row.enabled,
    percent: row.percent,
    minOrderTotal: row.minOrderTotal === null ? null : Number(row.minOrderTotal).toFixed(2),
    appliesToPickup: row.appliesToPickup,
    appliesToDelivery: row.appliesToDelivery,
  };
}

export async function getDepositPolicy(tenantId: string): Promise<DepositPolicyTerms | null> {
  const [row] = await withTenant(tenantId, (tx) => tx.select().from(depositPolicies).where(eq(depositPolicies.tenantId, tenantId)).limit(1));
  return row ? toTerms(row) : null;
}

/** Validates and normalizes; throws `DepositPolicyInvalidError` naming the field. */
export function normalizeDepositPolicy(input: DepositPolicyInput): DepositPolicyTerms {
  if (!Number.isInteger(input.percent) || input.percent < 1 || input.percent > 99) throw new DepositPolicyInvalidError("percent");
  const rawMin = input.minOrderTotal?.trim() ?? "";
  if (rawMin !== "" && !AMOUNT_RE.test(rawMin)) throw new DepositPolicyInvalidError("minOrderTotal");
  if (!input.appliesToPickup && !input.appliesToDelivery) throw new DepositPolicyInvalidError("fulfilment");
  return {
    enabled: input.enabled === true,
    percent: input.percent,
    minOrderTotal: rawMin === "" ? null : Number(rawMin).toFixed(2),
    appliesToPickup: input.appliesToPickup === true,
    appliesToDelivery: input.appliesToDelivery === true,
  };
}

export async function saveDepositPolicy(
  actor: { tenantId: string; userId: string; fingerprint?: AuditFingerprint },
  input: DepositPolicyInput,
): Promise<DepositPolicyTerms> {
  const next = normalizeDepositPolicy(input);
  return withTenant(actor.tenantId, async (tx) => {
    const [existing] = await tx.select().from(depositPolicies).where(eq(depositPolicies.tenantId, actor.tenantId)).for("update").limit(1);
    const values = { ...next, updatedByUserId: actor.userId, updatedAt: new Date() };
    if (existing) {
      await tx.update(depositPolicies).set(values).where(eq(depositPolicies.id, existing.id));
    } else {
      await tx.insert(depositPolicies).values({ tenantId: actor.tenantId, ...values });
    }
    await recordAuditEvent(
      { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
      {
        action: "payment.deposit_policy_updated", entityType: "deposit_policy", entityId: actor.tenantId,
        summary: next.enabled ? `Deposit policy set: ${next.percent}% up front` : "Deposit policy turned off",
        metadata: { before: existing ? toTerms(existing) : null, after: next },
        actorType: "user",
      },
      tx,
    );
    return next;
  });
}

/**
 * HOOK — "a deposit only for customers whose history is poor" (design §2).
 * Order protection (customer risk scoring) does not exist on this base, so
 * nothing can be assessed and the policy applies to every shopper. The order
 * protection package replaces this body; `placeOrder` already asks it.
 */
export type CustomerRiskVerdict = "not_assessed" | "deposit_required" | "deposit_waived";
export function depositRequiredByCustomerRisk(_customer: { customerId?: string; customerPhone: string }): CustomerRiskVerdict {
  return "not_assessed";
}
