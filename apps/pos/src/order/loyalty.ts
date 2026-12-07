import { planRedemption, refundTenderSplit, toMinor, fromMinor, DEFAULT_LOYALTY_RULES, type RedemptionPlan, type RefundBasis } from "@shared/loyalty";

/** What the till learned from `window.pos.loyaltyLookup` (G13). */
export type TillCustomer = {
  phone: string;
  /** Masked by the server: first name and the initial of the last ("Mona H."). */
  name: string | null;
  credit: number;
  points: number;
  rules: {
    creditEnabled: boolean; pointsEnabled: boolean; pointValue: string; minRedeemPoints: number; maxRedeemPercent: number;
    earnPoints: number; earnPerAmount: string; expiryMonths: number; tillSpendEnabled: boolean; tillSpendLimit: string;
  };
  /**
   * How a spend is authorised (review #3): `otp` — a code goes to the
   * customer's WhatsApp; `name` — the cashier confirms the masked name, up to
   * `rules.tillSpendLimit` a sale; `off` — the merchant turned it off.
   */
  verification: "otp" | "name" | "off";
};

/** A number worth looking up — the till's sentinel and fragments are not. Mirrors the server's `walletKey`. */
export function isUsablePhone(phone: string): boolean {
  return phone.replace(/\D/g, "").replace(/^0+/, "").length >= 8;
}

/**
 * What to ask the server to hold for this ticket: the same plan the web
 * checkout and the server use (points first, capped by the programme's share
 * and minimum, then credit), on the ticket's FINAL total.
 */
export function planTillRedemption(customer: TillCustomer, ticketTotal: number, use: { credit: boolean; points: boolean }): RedemptionPlan {
  const rules = { ...DEFAULT_LOYALTY_RULES, ...customer.rules };
  const plan = planRedemption({
    totalMinor: toMinor(ticketTotal),
    creditMinor: toMinor(customer.credit),
    points: customer.points,
    rules,
    useCredit: use.credit,
    usePoints: use.points,
  });
  if (customer.verification !== "name") return plan;
  // No code can reach the customer: the server allows at most the merchant's
  // per-sale cap, so ask for no more (points first, as the plan does).
  const limit = toMinor(rules.tillSpendLimit);
  const value = toMinor(rules.pointValue);
  let points = value > 0 ? Math.min(plan.points, Math.floor(limit / value)) : 0;
  if (points < Math.max(1, rules.minRedeemPoints)) points = 0;
  const pointsValueMinor = points * value;
  return { points, pointsValueMinor, creditMinor: Math.max(0, Math.min(plan.creditMinor, limit - pointsValueMinor)) };
}

/** Why the till may not spend this customer's balance right now, or null when it may (review #3). */
export function tillSpendBlock(customer: TillCustomer, nameConfirmed: boolean): string | null {
  if (customer.verification === "off") return "Paying with credit or points at the till is switched off for this store";
  if (customer.verification === "name" && !nameConfirmed) return "Confirm the customer's name before using the balance";
  return null;
}

export type BalanceTender = { method: "store_credit" | "points"; amount: number };

/** The tenders a server claim pays — they must equal the claim exactly, or the sale is refused. */
export function claimTenders(claim: { credit: number; pointsValue: number }): BalanceTender[] {
  const out: BalanceTender[] = [];
  if (claim.pointsValue > 0) out.push({ method: "points", amount: fromMinor(toMinor(claim.pointsValue)) });
  if (claim.credit > 0) out.push({ method: "store_credit", amount: fromMinor(toMinor(claim.credit)) });
  return out;
}


/**
 * A partial refund's starting tenders (review #10): the split the server will
 * require for `amount` — points and store credit first, the rest in cash —
 * from the sale's `loyalty` basis (sent with the sale detail) and its earlier
 * refunds. A sale that spent no balance is all cash.
 */
export function partialRefundTenders(
  sale: { loyalty?: RefundBasis; refunds: { payments: { method?: string; amount: string | number }[] }[] },
  amount: number,
): Array<{ method: "cash" | "store_credit" | "points"; amount: number }> {
  const before = sale.refunds.flatMap((r) => r.payments).reduce((s, p) => s + toMinor(p.amount), 0);
  return refundTenderSplit(sale.loyalty ?? null, before, amount);
}

/** Shared with the dashboard refund form (G13). */
export { fullRefundTenders } from "@shared/loyalty";
