// Deposit math (#232). Client-safe and pure: the checkout form, the order page
// and `placeOrder` all call these, so the shopper sees the figure the server
// stores. The server is still the authority — it computes and persists
// `orders.deposit_amount` once, at placement.

/** A tenant's deposit policy as checkout needs it (`deposit_policies`). */
export type DepositPolicyTerms = {
  enabled: boolean;
  /** Whole percent, 1–99. */
  percent: number;
  /** 2-dp string, or null: a deposit applies only from this order total (inclusive). */
  minOrderTotal: string | null;
  appliesToPickup: boolean;
  appliesToDelivery: boolean;
};

const AMOUNT_RE = /^(\d+)(?:\.(\d{1,2}))?$/;

/** 2-dp amount string → integer minor units, from its digits (never a float multiply). */
function toMinor(amount: string): number {
  const m = AMOUNT_RE.exec(amount);
  if (!m) throw new Error(`not a non-negative 2-dp amount: ${JSON.stringify(amount)}`);
  const minor = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  if (!Number.isSafeInteger(minor)) throw new Error("amount out of range");
  return minor;
}

function fromMinor(minor: number): string {
  return `${Math.floor(minor / 100)}.${String(minor % 100).padStart(2, "0")}`;
}

export function assertDepositPercent(percent: number): void {
  if (!Number.isInteger(percent) || percent < 1 || percent > 99) {
    throw new Error(`deposit percent must be a whole number from 1 to 99 (got ${percent})`);
  }
}

/**
 * `percent` of `total`, rounded HALF UP to WHOLE currency units (EGP 246.912 →
 * 247.00). Null when that rounds to nothing or to the whole total: then there
 * is no deposit and the order follows the normal payment rules.
 */
export function computeDeposit(total: string, percent: number): string | null {
  assertDepositPercent(percent);
  const totalMinor = toMinor(total);
  // total * percent is an exact integer (minor units × whole percent); one
  // unit is 100 minor × 100 percent, so this is round(total * pct / 100) in units.
  const scaled = totalMinor * percent;
  const units = Math.floor((scaled + 5_000) / 10_000);
  const depositMinor = units * 100;
  if (depositMinor <= 0 || depositMinor >= totalMinor) return null;
  return fromMinor(depositMinor);
}

/** Whether this order must take a deposit under `policy`. Web storefront orders only. */
export function depositApplies(
  policy: DepositPolicyTerms | null,
  order: { channel: "web" | "pos" | "whatsapp"; fulfillmentType: "pickup" | "delivery"; total: string },
): boolean {
  if (!policy || !policy.enabled) return false;
  if (order.channel !== "web") return false;
  if (order.fulfillmentType === "pickup" && !policy.appliesToPickup) return false;
  if (order.fulfillmentType === "delivery" && !policy.appliesToDelivery) return false;
  if (policy.minOrderTotal !== null && toMinor(order.total) < toMinor(policy.minOrderTotal)) return false;
  return true;
}

/**
 * What the shopper pays before the order is fulfilled: the deposit when one
 * was taken at placement, otherwise the whole total. The gateway is asked for
 * exactly this and the webhook accepts exactly this.
 */
export function amountDueUpFront(order: { depositAmount: string | null; total: string }): string {
  return order.depositAmount ?? order.total;
}

/** What is still owed on an order: its total less every tender received (never negative). */
export function balanceDue(total: string, tenders: string[]): string {
  const paid = tenders.reduce((n, t) => n + toMinor(t), 0);
  return fromMinor(Math.max(0, toMinor(total) - paid));
}
