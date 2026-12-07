/**
 * Loyalty points and store credit — the pure arithmetic (G13, #251).
 *
 * Client-safe (no server imports): the storefront, the till (through
 * `@shared/loyalty`) and the server all compute with these functions, so what
 * a page or a till shows is what the server recomputes. Every amount is in
 * integer minor units (piastres / halalas) or whole points; money crosses the
 * boundary once, through `toMinor` / `fromMinor`.
 *
 * Spec: docs/moai/specs/2026-12-08-loyalty-store-credit-design.md
 */

/** A tenant's programme, as every evaluator sees it. Money fields are numeric strings. */
export type LoyaltyRules = {
  creditEnabled: boolean;
  pointsEnabled: boolean;
  /** Points credited per `earnPerAmount` spent. */
  earnPoints: number;
  /** The spend that earns `earnPoints`, e.g. "10.00". */
  earnPerAmount: string;
  /** What one point pays, e.g. "0.10". Whole minor units (≥ 0.01). */
  pointValue: string;
  /** The fewest points one redemption may use. */
  minRedeemPoints: number;
  /** The largest share of an order's total points may pay, 1–100. */
  maxRedeemPercent: number;
  /** How long an earning stays spendable, 1–60 months. */
  expiryMonths: number;
  /** Whether a till may spend a balance at all (review #3). Earning at the till is unaffected. */
  tillSpendEnabled: boolean;
  /**
   * The most a till may spend from a balance in one sale when the customer
   * cannot be sent a one-time code (no WhatsApp sender) and the cashier only
   * confirms the masked name. e.g. "100.00".
   */
  tillSpendLimit: string;
};

export const DEFAULT_LOYALTY_RULES: LoyaltyRules = {
  creditEnabled: false,
  pointsEnabled: false,
  earnPoints: 1,
  earnPerAmount: "10.00",
  pointValue: "0.10",
  minRedeemPoints: 100,
  maxRedeemPercent: 50,
  expiryMonths: 12,
  tillSpendEnabled: true,
  tillSpendLimit: "100.00",
};

export function toMinor(amount: number | string): number {
  return Math.round(Number(amount) * 100);
}

export function fromMinor(minor: number): number {
  return minor / 100;
}

/** "12.34" from 1234 — the numeric-string form the database stores. */
export function minorToMoney(minor: number): string {
  const sign = minor < 0 ? "-" : "";
  const abs = Math.abs(Math.trunc(minor));
  return `${sign}${Math.floor(abs / 100)}.${String(abs % 100).padStart(2, "0")}`;
}

/**
 * Points earned on `earnBaseMinor` — what the customer paid in money for the
 * order after every discount, VAT and service charge included, delivery fee
 * and any credit or points used excluded (spec §1). Whole steps only.
 */
export function earnPoints(earnBaseMinor: number, rules: LoyaltyRules): number {
  if (!rules.pointsEnabled || earnBaseMinor <= 0) return 0;
  const step = toMinor(rules.earnPerAmount);
  if (step <= 0 || rules.earnPoints <= 0) return 0;
  return Math.floor(earnBaseMinor / step) * Math.floor(rules.earnPoints);
}

/** The money `points` pay at the programme's point value. */
export function pointsValueMinor(points: number, rules: LoyaltyRules): number {
  return points * toMinor(rules.pointValue);
}

export type RedemptionPlan = { points: number; pointsValueMinor: number; creditMinor: number };

/**
 * What a checkout or a till applies, after every discount, on the final total
 * (spec §1): points first — at least `minRedeemPoints`, at most
 * `maxRedeemPercent` of the total — then store credit for what is left.
 * Never more than the balance, never more than the total.
 */
export function planRedemption(input: {
  totalMinor: number;
  creditMinor: number;
  points: number;
  rules: LoyaltyRules;
  usePoints: boolean;
  useCredit: boolean;
}): RedemptionPlan {
  const { totalMinor, rules } = input;
  let points = 0;
  let pointsValue = 0;
  const value = toMinor(rules.pointValue);
  if (input.usePoints && rules.pointsEnabled && value > 0 && input.points > 0 && totalMinor > 0) {
    const capMinor = Math.floor((totalMinor * Math.min(100, Math.max(0, rules.maxRedeemPercent))) / 100);
    const maxByShare = Math.floor(capMinor / value);
    const candidate = Math.min(Math.floor(input.points), maxByShare);
    if (candidate >= Math.max(1, rules.minRedeemPoints)) {
      points = candidate;
      pointsValue = candidate * value;
    }
  }
  let credit = 0;
  if (input.useCredit && rules.creditEnabled && input.creditMinor > 0) {
    credit = Math.max(0, Math.min(input.creditMinor, totalMinor - pointsValue));
  }
  return { points, pointsValueMinor: pointsValue, creditMinor: credit };
}

/**
 * The part of `amount` that `refundedMinor` of `totalMinor` accounts for,
 * rounded half up — CUMULATIVE, so each refund takes
 * `cumulativeShare(after) − cumulativeShare(before)` and the parts always sum
 * to the whole. Once the order is fully refunded it is exactly `amount`.
 */
export function cumulativeShare(amount: number, refundedMinor: number, totalMinor: number): number {
  if (amount === 0 || refundedMinor <= 0) return 0;
  if (totalMinor <= 0 || refundedMinor >= totalMinor) return amount;
  // BigInt (constructed, not literal — the shared tsconfig targets below
  // ES2020) so the product cannot lose precision at any realistic magnitude.
  const two = BigInt(2);
  const a = BigInt(Math.abs(Math.trunc(amount)));
  const num = a * BigInt(Math.trunc(refundedMinor)) * two + BigInt(Math.trunc(totalMinor));
  const share = Number(num / (two * BigInt(Math.trunc(totalMinor))));
  return amount < 0 ? -share : share;
}

export type LoyaltySpent = { totalMinor: number; creditSpentMinor: number; pointsSpent: number; pointsValueSpentMinor: number };
export type LoyaltyReturned = { refundedBeforeMinor: number; creditReturnedMinor: number; pointsReturned: number; pointsValueReturnedMinor: number };
export type RefundLoyaltyShare = { creditMinor: number; points: number; pointsValueMinor: number };

/**
 * What one refund of `refundMinor` must give back to the loyalty tenders the
 * order was paid with (spec §7): pro rata to the order total, cumulatively.
 * The till and the dashboard prefill these; the server refuses a refund whose
 * `store_credit` / `points` payments do not carry them.
 */
export function refundLoyaltyShare(order: LoyaltySpent, before: LoyaltyReturned, refundMinor: number): RefundLoyaltyShare {
  const after = before.refundedBeforeMinor + refundMinor;
  const credit = cumulativeShare(order.creditSpentMinor, after, order.totalMinor) - before.creditReturnedMinor;
  const points = Math.max(0, cumulativeShare(order.pointsSpent, after, order.totalMinor) - before.pointsReturned);
  // The money those points are worth is the POINTS returned at the rate they
  // were spent at (review #7) — never a separately rounded share, which could
  // value 3 points at 0.29. Once every point is back, exactly what is left.
  const value = before.pointsReturned + points >= order.pointsSpent
    ? order.pointsValueSpentMinor - before.pointsValueReturnedMinor
    : order.pointsSpent > 0 ? Math.round((points * order.pointsValueSpentMinor) / order.pointsSpent) : 0;
  return { creditMinor: Math.max(0, credit), points, pointsValueMinor: Math.max(0, value) };
}

export type PointsEntry = {
  id: string;
  entryType: "earn" | "redeem" | "return" | "reverse" | "expire" | "adjust" | "issue";
  amount: number;
  createdAt: Date;
  expiresAt: Date | null;
  /** For an `expire` entry: the lot it expired. */
  sourceEntryId: string | null;
};

/**
 * The lots that have expired by `now` and how much of each is still unspent
 * (spec §1). Spending consumes the OLDEST-CREDITED lots first; points a till
 * is holding count as spent (`heldPoints`), so a hold protects them. A lot's
 * earlier `expire` entries are subtracted, so nothing expires twice.
 */
export function pointsToExpire(entries: PointsEntry[], heldPoints: number, now: Date): Array<{ lotId: string; points: number }> {
  const lots = entries
    .filter((e) => e.amount > 0 && e.entryType !== "expire")
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const expiredByLot = new Map<string, number>();
  for (const e of entries) {
    if (e.entryType === "expire" && e.sourceEntryId) {
      expiredByLot.set(e.sourceEntryId, (expiredByLot.get(e.sourceEntryId) ?? 0) - e.amount);
    }
  }
  // A debit that names its lot (a refund's or cancel's reversal of the points
  // an order earned — review #5) comes off THAT lot first; only what the lot
  // cannot cover joins the oldest-first pool. Otherwise reversing a fresh
  // lot would eat an older one and rescue it from expiry.
  const lotIds = new Set(lots.map((l) => l.id));
  const targeted = new Map<string, number>();
  let debits = Math.max(0, heldPoints);
  for (const e of entries) {
    if (e.amount >= 0 || e.entryType === "expire") continue;
    if (e.sourceEntryId && lotIds.has(e.sourceEntryId)) targeted.set(e.sourceEntryId, (targeted.get(e.sourceEntryId) ?? 0) - e.amount);
    else debits -= e.amount;
  }
  for (const lot of lots) {
    const want = targeted.get(lot.id) ?? 0;
    if (want === 0) continue;
    const take = Math.min(Math.max(0, lot.amount - (expiredByLot.get(lot.id) ?? 0)), want);
    expiredByLot.set(lot.id, (expiredByLot.get(lot.id) ?? 0) + take);
    debits += want - take;
  }
  const out: Array<{ lotId: string; points: number }> = [];
  for (const lot of lots) {
    const avail = lot.amount - (expiredByLot.get(lot.id) ?? 0);
    const take = Math.min(Math.max(0, avail), debits);
    debits -= take;
    const leftover = avail - take;
    if (leftover > 0 && lot.expiresAt && lot.expiresAt.getTime() <= now.getTime()) {
      out.push({ lotId: lot.id, points: leftover });
    }
  }
  return out;
}

/**
 * What the till may show of a customer's name (review #3): the first name and
 * the initial of the last — "Mona Ahmed Hassan" → "Mona H." — enough for the
 * cashier to confirm with the person at the counter, not enough to learn who
 * owns a number by typing it in.
 */
export function maskName(name: string | null | undefined): string | null {
  const parts = (name ?? "").trim().split(/\s+/).filter(Boolean);
  if (parts.length === 0) return null;
  if (parts.length === 1) return parts[0];
  return `${parts[0]} ${Array.from(parts[parts.length - 1])[0]}.`;
}

/** `date` plus whole calendar months (clamped to the month's last day). */
export function addMonths(date: Date, months: number): Date {
  const d = new Date(date.getTime());
  const day = d.getUTCDate();
  d.setUTCDate(1);
  d.setUTCMonth(d.getUTCMonth() + months);
  const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
  d.setUTCDate(Math.min(day, last));
  return d;
}

/** What a sale spent from a balance and has been given back — the server's `OrderLoyalty`, in plain numbers. */
export type RefundBasis = LoyaltySpent & Omit<LoyaltyReturned, "refundedBeforeMinor">;

/**
 * The refund form's starting tenders for a refund of `refundAmount` (review
 * #10): exactly the split the server will require — `refundLoyaltyShare`, the
 * same function it runs — points and store credit first, the rest in cash.
 * `refundedBeforeMinor` is Σ the sale's earlier refund payments. A sale that
 * spent no balance (`basis` null) is all cash, as before.
 */
export function refundTenderSplit(
  basis: RefundBasis | null, refundedBeforeMinor: number, refundAmount: number,
): Array<{ method: "cash" | "store_credit" | "points"; amount: number }> {
  const refundMinor = toMinor(refundAmount);
  if (!basis || refundMinor <= 0) return [{ method: "cash", amount: fromMinor(Math.max(0, refundMinor)) }];
  const share = refundLoyaltyShare(basis, { ...basis, refundedBeforeMinor }, refundMinor);
  const out: Array<{ method: "cash" | "store_credit" | "points"; amount: number }> = [];
  if (share.pointsValueMinor > 0) out.push({ method: "points", amount: fromMinor(share.pointsValueMinor) });
  if (share.creditMinor > 0) out.push({ method: "store_credit", amount: fromMinor(share.creditMinor) });
  const cash = refundMinor - share.pointsValueMinor - share.creditMinor;
  if (cash > 0 || out.length === 0) out.push({ method: "cash", amount: fromMinor(Math.max(0, cash)) });
  return out;
}

type MoneyRow = { method: string; amount: string | number };

/**
 * The refund dialog's starting tenders for a FULL refund of what is left
 * (G13, spec §7): what the sale took in store credit and points goes back to
 * them first — the server refuses a split that does not — and the rest in
 * cash. A partial refund's exact split comes back in the server's refusal.
 */
export function fullRefundTenders(tenders: MoneyRow[], priorRefundPayments: MoneyRow[]): Array<{ method: "cash" | "store_credit" | "points"; amount: number }> {
  const minor = (rows: MoneyRow[], m?: string) => rows.filter((r) => m === undefined || r.method === m).reduce((s, r) => s + toMinor(r.amount), 0);
  const netMinor = minor(tenders) - minor(priorRefundPayments);
  if (netMinor <= 0) return [{ method: "cash", amount: 0 }];
  const out: Array<{ method: "cash" | "store_credit" | "points"; amount: number }> = [];
  let left = netMinor;
  for (const m of ["points", "store_credit"] as const) {
    const owed = Math.min(left, Math.max(0, minor(tenders, m) - minor(priorRefundPayments, m)));
    if (owed > 0) { out.push({ method: m, amount: fromMinor(owed) }); left -= owed; }
  }
  if (left > 0 || out.length === 0) out.push({ method: "cash", amount: fromMinor(left) });
  return out;
}
