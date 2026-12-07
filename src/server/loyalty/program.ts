import { eq } from "drizzle-orm";
import { withTenant, type Tx } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import type { Permission } from "@/server/rbac/permissions";
import { DEFAULT_LOYALTY_RULES, toMinor, type LoyaltyRules } from "@/lib/loyalty";
import { loyaltyPrograms, type LoyaltyProgram } from "./schema";
import { LoyaltyValidationError } from "./errors";

export function rulesFromRow(row: LoyaltyProgram): LoyaltyRules {
  return {
    creditEnabled: row.creditEnabled,
    pointsEnabled: row.pointsEnabled,
    earnPoints: row.earnPoints,
    earnPerAmount: row.earnPerAmount,
    pointValue: row.pointValue,
    minRedeemPoints: row.minRedeemPoints,
    maxRedeemPercent: row.maxRedeemPercent,
    expiryMonths: row.expiryMonths,
    tillSpendEnabled: row.tillSpendEnabled,
    tillSpendLimit: Number(row.tillSpendLimit).toFixed(2),
  };
}

/** The tenant's programme, or null when it never set one up (both off). */
export async function getLoyaltyRulesTx(tx: Tx): Promise<LoyaltyRules | null> {
  const [row] = await tx.select().from(loyaltyPrograms).limit(1);
  return row ? rulesFromRow(row) : null;
}

export async function getLoyaltyRules(tenantId: string): Promise<LoyaltyRules> {
  return withTenant(tenantId, async (tx) => (await getLoyaltyRulesTx(tx)) ?? DEFAULT_LOYALTY_RULES);
}

export function isProgrammeOn(rules: LoyaltyRules | null): rules is LoyaltyRules {
  return Boolean(rules && (rules.creditEnabled || rules.pointsEnabled));
}

export type LoyaltyActor = {
  tenantId: string;
  actorUserId: string;
  permissions: Permission[];
  fingerprint?: AuditFingerprint;
};

function validate(rules: LoyaltyRules): void {
  const intIn = (n: number, lo: number, hi: number, name: string) => {
    if (!Number.isInteger(n) || n < lo || n > hi) throw new LoyaltyValidationError(`${name} must be a whole number from ${lo} to ${hi}`);
  };
  const moneyMin = (s: string, name: string) => {
    if (!/^\d{1,9}(\.\d{1,2})?$/.test(s) || toMinor(s) < 1) throw new LoyaltyValidationError(`${name} must be at least 0.01, with at most 2 decimals`);
  };
  intIn(rules.earnPoints, 1, 100000, "Points per step");
  moneyMin(rules.earnPerAmount, "Spend per step");
  moneyMin(rules.pointValue, "Point value");
  intIn(rules.minRedeemPoints, 1, 10_000_000, "Minimum points");
  intIn(rules.maxRedeemPercent, 1, 100, "Maximum share");
  intIn(rules.expiryMonths, 1, 60, "Expiry");
  moneyMin(rules.tillSpendLimit, "Till spending limit");
}

/**
 * Saves the programme (spec §10) — `loyalty:manage`, audited. Settings apply
 * from now on: points already earned keep the expiry they were credited with.
 */
export async function updateLoyaltyProgram(actor: LoyaltyActor, rules: LoyaltyRules): Promise<LoyaltyRules> {
  if (!actor.permissions.includes("loyalty:manage")) throw new LoyaltyValidationError("you need the loyalty:manage permission");
  const next: LoyaltyRules = {
    ...rules,
    earnPerAmount: Number(rules.earnPerAmount).toFixed(2),
    pointValue: Number(rules.pointValue).toFixed(2),
    tillSpendEnabled: rules.tillSpendEnabled ?? DEFAULT_LOYALTY_RULES.tillSpendEnabled,
    tillSpendLimit: Number(rules.tillSpendLimit ?? DEFAULT_LOYALTY_RULES.tillSpendLimit).toFixed(2),
  };
  validate(next);
  return withTenant(actor.tenantId, async (tx) => {
    const before = await getLoyaltyRulesTx(tx);
    const values = { ...next, updatedByUserId: actor.actorUserId, updatedAt: new Date() };
    await tx.insert(loyaltyPrograms).values({ tenantId: actor.tenantId, ...values })
      .onConflictDoUpdate({ target: loyaltyPrograms.tenantId, set: values });
    await recordAuditEvent(
      { tenantId: actor.tenantId, actorUserId: actor.actorUserId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
      {
        action: "loyalty.settings_updated", entityType: "loyalty_program", entityId: actor.tenantId,
        summary: `Loyalty programme updated (credit ${next.creditEnabled ? "on" : "off"}, points ${next.pointsEnabled ? "on" : "off"})`,
        metadata: { before, after: next },
        actorType: "user",
      },
      tx,
    );
    const [row] = await tx.select().from(loyaltyPrograms).where(eq(loyaltyPrograms.tenantId, actor.tenantId));
    return rulesFromRow(row);
  });
}
