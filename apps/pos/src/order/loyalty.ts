import { planRedemption, toMinor, fromMinor, DEFAULT_LOYALTY_RULES, type RedemptionPlan } from "@shared/loyalty";

/** What the till learned from `window.pos.loyaltyLookup` (G13). */
export type TillCustomer = {
  phone: string;
  name: string | null;
  credit: number;
  points: number;
  rules: { creditEnabled: boolean; pointsEnabled: boolean; pointValue: string; minRedeemPoints: number; maxRedeemPercent: number; earnPoints: number; earnPerAmount: string; expiryMonths: number };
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
  return planRedemption({
    totalMinor: toMinor(ticketTotal),
    creditMinor: toMinor(customer.credit),
    points: customer.points,
    rules: { ...DEFAULT_LOYALTY_RULES, ...customer.rules },
    useCredit: use.credit,
    usePoints: use.points,
  });
}

export type BalanceTender = { method: "store_credit" | "points"; amount: number };

/** The tenders a server claim pays — they must equal the claim exactly, or the sale is refused. */
export function claimTenders(claim: { credit: number; pointsValue: number }): BalanceTender[] {
  const out: BalanceTender[] = [];
  if (claim.pointsValue > 0) out.push({ method: "points", amount: fromMinor(toMinor(claim.pointsValue)) });
  if (claim.credit > 0) out.push({ method: "store_credit", amount: fromMinor(toMinor(claim.credit)) });
  return out;
}


/** Shared with the dashboard refund form (G13). */
export { fullRefundTenders } from "@shared/loyalty";
