/**
 * THE promotion calculation (spec §2–§5). Pure and client-safe: the server
 * (`placeOrder`), the storefront, the WhatsApp runner and the till all call
 * this with the same rule objects, which is what makes a total computed in a
 * browser or on a till equal the server's recomputation.
 *
 * Every amount is converted to integer piastres ONCE on the way in and back
 * ONCE on the way out; every split in between is integer (BigInt where a
 * product could pass 2^53), so no float error accumulates.
 *
 * Evaluation order, each step taking only from what the previous ones left
 * on each line (so nothing can go below zero):
 *   automatic buy X get Y → automatic percentage → automatic fixed →
 *   automatic free delivery → the coupon (at most one).
 * Within a step rules run in id order. Every threshold is judged against the
 * merchandise subtotal — the cart before any promotion.
 */
import { normalizeCouponCode, ruleUnavailability, type PromotionRule, type PromotionType, type RuleContext, type RuleUnavailability } from "./promotion-rules";

export type PromotionLine = {
  productId: string;
  /** The line's effective unit price (sale price + modifiers). */
  unitPrice: number;
  quantity: number;
  /** The line's amount BEFORE promotions — `computeLineTotal(line)`, i.e.
   *  after its manual POS line discount. Passed in rather than recomputed so
   *  a replayed line's snapshot total is honoured as-is. */
  lineTotal: number;
};

export type PromotionContext = RuleContext & {
  /** The delivery fee before promotions; 0 for pickup and the till. */
  deliveryFee: number;
  couponCode?: string | null;
};

export type CouponRejection = "invalid" | "expired" | "not_started" | "exhausted" | "not_applicable" | "minimum_not_met";

export type CouponOutcome =
  | { code: string; status: "applied" }
  | { code: string; status: "rejected"; reason: CouponRejection; minSubtotal?: number };

export type AppliedPromotion = {
  promotionId: string;
  code: string | null;
  nameEn: string;
  nameAr: string;
  type: PromotionType;
  /** Index-aligned with the input lines. */
  lineAmounts: number[];
  lineDiscount: number;
  deliveryDiscount: number;
};

export type PromotionEvaluation = {
  merchandiseSubtotal: number;
  applied: AppliedPromotion[];
  /** Σ promotion discount per line, index-aligned with the input lines. */
  lineDiscounts: number[];
  deliveryDiscount: number;
  discountTotal: number;
  coupon: CouponOutcome | null;
  /** The nearest automatic free-delivery threshold, for the cart's progress bar. */
  freeDelivery: { threshold: number; remaining: number } | null;
};

const TYPE_RANK: Record<PromotionType, number> = { buy_x_get_y: 0, percentage: 1, fixed: 2, free_delivery: 3 };

const toCents = (n: number) => Math.round(n * 100);
const fromCents = (c: number) => c / 100;
/** A percent string ("12.5") as basis points (1250). */
const basisPoints = (v: string | null) => Math.round(Number(v ?? "0") * 100);
/** round_half_up(cents × bp / 10000), exact. */
function percentOf(cents: number, bp: number): number {
  return Number((BigInt(cents) * BigInt(bp) + BigInt(5000)) / BigInt(10000));
}

/**
 * Splits `total` cents across `weights` in proportion, exactly: floors first,
 * then the leftover cents go to the largest remainders (ties: lower index).
 * Zero total or zero weights allocate nothing.
 */
export function allocateCents(total: number, weights: number[]): number[] {
  const sum = weights.reduce((s, w) => s + w, 0);
  if (total <= 0 || sum <= 0) return weights.map(() => 0);
  const T = BigInt(total);
  const W = BigInt(sum);
  const shares = weights.map((w) => (T * BigInt(w)) / W);
  const rems = weights.map((w, i) => ({ i, r: (T * BigInt(w)) % W }));
  let leftover = total - shares.reduce((s, x) => s + Number(x), 0);
  rems.sort((a, b) => (a.r === b.r ? a.i - b.i : a.r > b.r ? -1 : 1));
  const out = shares.map(Number);
  for (const { i } of rems) {
    if (leftover <= 0) break;
    if (weights[i] <= 0) continue;
    out[i] += 1;
    leftover -= 1;
  }
  return out;
}

const inSet = (set: string[] | null, productId: string) => set === null || set.includes(productId);

/** Coupon reasons as a shopper reads them (spec §11). A paused code reads as
 *  unknown so it does not advertise that it exists. */
export function couponRejectionFor(why: RuleUnavailability): CouponRejection {
  switch (why) {
    case "paused": return "invalid";
    case "not_started": return "not_started";
    case "expired": return "expired";
    case "exhausted": return "exhausted";
    default: return "not_applicable";
  }
}

type Unit = { line: number; cents: number };

function unitsOf(lines: PromotionLine[], set: string[] | null): Unit[] {
  const units: Unit[] = [];
  lines.forEach((l, i) => {
    if (!inSet(set, l.productId)) return;
    const cents = toCents(l.unitPrice);
    for (let q = 0; q < l.quantity; q++) units.push({ line: i, cents });
  });
  // Cheapest first; ties by line index — the same order on every evaluator.
  return units.sort((a, b) => a.cents - b.cents || a.line - b.line);
}

/** Buy X get Y (spec §4): which units are rewarded, as a count per line. */
function bxgyRewards(rule: PromotionRule, lines: PromotionLine[]): number[] {
  const x = rule.buyQuantity ?? 0;
  const y = rule.getQuantity ?? 0;
  const counts = lines.map(() => 0);
  if (x < 1 || y < 1) return counts;
  let rewards: Unit[];
  if (rule.getProductIds === null) {
    const eligible = unitsOf(lines, rule.productIds);
    rewards = eligible.slice(0, Math.floor(eligible.length / (x + y)) * y);
  } else {
    const gets = unitsOf(lines, rule.getProductIds);
    const buys = lines.reduce((s, l) => s + (inSet(rule.productIds, l.productId) ? l.quantity : 0), 0);
    let k = Math.min(gets.length, y * Math.floor(buys / x));
    for (; k > 0; k--) {
      const chosen = gets.slice(0, k);
      const chosenFromBuySet = chosen.filter((u) => inSet(rule.productIds, lines[u.line].productId)).length;
      if (k <= y * Math.floor((buys - chosenFromBuySet) / x)) break;
    }
    rewards = gets.slice(0, k);
  }
  for (const u of rewards) counts[u.line] += 1;
  return counts;
}

/** One rule's discount in cents, per line and on delivery, against what is left. */
function discountFor(
  rule: PromotionRule, lines: PromotionLine[], remaining: number[], deliveryLeft: number,
): { perLine: number[]; delivery: number } {
  const none = { perLine: lines.map(() => 0), delivery: 0 };
  switch (rule.type) {
    case "free_delivery":
      return { ...none, delivery: deliveryLeft };
    case "buy_x_get_y": {
      const bp = basisPoints(rule.value ?? "100");
      const rewards = bxgyRewards(rule, lines);
      return {
        ...none,
        perLine: lines.map((l, i) => Math.min(remaining[i], rewards[i] * percentOf(toCents(l.unitPrice), bp))),
      };
    }
    case "percentage":
    case "fixed": {
      const weights = lines.map((l, i) => (inSet(rule.productIds, l.productId) ? remaining[i] : 0));
      const eligible = weights.reduce((s, w) => s + w, 0);
      const amount = rule.type === "percentage"
        ? percentOf(eligible, basisPoints(rule.value))
        : Math.min(toCents(Number(rule.value ?? "0")), eligible);
      return { ...none, perLine: allocateCents(amount, weights) };
    }
  }
}

export function evaluatePromotions(
  rules: PromotionRule[], lines: PromotionLine[], ctx: PromotionContext,
): PromotionEvaluation {
  const starts = lines.map((l) => Math.max(0, toCents(l.lineTotal)));
  const merchandise = starts.reduce((s, c) => s + c, 0);
  const remaining = [...starts];
  let deliveryLeft = Math.max(0, toCents(ctx.deliveryFee));
  const applied: AppliedPromotion[] = [];

  const meetsMinimum = (r: PromotionRule) => r.minSubtotal === null || merchandise >= toCents(Number(r.minSubtotal));
  const ordered = [...rules].sort((a, b) => TYPE_RANK[a.type] - TYPE_RANK[b.type] || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

  const apply = (rule: PromotionRule): boolean => {
    const { perLine, delivery } = discountFor(rule, lines, remaining, deliveryLeft);
    const lineCents = perLine.reduce((s, c) => s + c, 0);
    if (lineCents === 0 && delivery === 0) return false;
    perLine.forEach((c, i) => { remaining[i] -= c; });
    deliveryLeft -= delivery;
    applied.push({
      promotionId: rule.id, code: rule.code, nameEn: rule.nameEn, nameAr: rule.nameAr, type: rule.type,
      lineAmounts: perLine.map(fromCents), lineDiscount: fromCents(lineCents), deliveryDiscount: fromCents(delivery),
    });
    return true;
  };

  for (const rule of ordered) {
    if (rule.code !== null) continue;
    if (ruleUnavailability(rule, ctx) !== null || !meetsMinimum(rule)) continue;
    apply(rule);
  }

  let coupon: CouponOutcome | null = null;
  const wanted = ctx.couponCode ? normalizeCouponCode(ctx.couponCode) : "";
  if (wanted) {
    const rule = rules.find((r) => r.code === wanted);
    const why = rule ? ruleUnavailability(rule, ctx) : "paused";
    if (!rule || why !== null) {
      coupon = { code: wanted, status: "rejected", reason: couponRejectionFor(why ?? "paused") };
    } else if (!meetsMinimum(rule)) {
      coupon = { code: wanted, status: "rejected", reason: "minimum_not_met", minSubtotal: Number(rule.minSubtotal) };
    } else if (!apply(rule)) {
      coupon = { code: wanted, status: "rejected", reason: "not_applicable" };
    } else {
      coupon = { code: wanted, status: "applied" };
    }
  }

  const lineDiscounts = starts.map((s, i) => s - remaining[i]);
  const deliveryDiscount = Math.max(0, toCents(ctx.deliveryFee)) - deliveryLeft;

  // The nearest automatic free-delivery threshold that is live right now.
  const thresholds = ordered
    .filter((r) => r.code === null && r.type === "free_delivery" && r.minSubtotal !== null && ruleUnavailability(r, ctx) === null)
    .map((r) => toCents(Number(r.minSubtotal)))
    .sort((a, b) => a - b);
  const next = thresholds.find((t) => t > merchandise) ?? thresholds[thresholds.length - 1];
  const freeDelivery = next === undefined ? null : { threshold: fromCents(next), remaining: fromCents(Math.max(0, next - merchandise)) };

  return {
    merchandiseSubtotal: fromCents(merchandise),
    applied,
    lineDiscounts: lineDiscounts.map(fromCents),
    deliveryDiscount: fromCents(deliveryDiscount),
    discountTotal: fromCents(lineDiscounts.reduce((s, c) => s + c, 0) + deliveryDiscount),
    coupon,
    freeDelivery,
  };
}

/**
 * A replayed sale's promotions as the TILL applied them (spec §9, till wins),
 * shaped like an evaluation. Defensive only in what cannot be honoured: a
 * line can never be discounted past its own total, nor delivery past its fee,
 * so claims are clamped in order. Nothing is re-decided.
 */
export function evaluationFromClaims(
  claims: AppliedPromotion[], lines: PromotionLine[], deliveryFee: number,
): PromotionEvaluation {
  const remaining = lines.map((l) => Math.max(0, toCents(l.lineTotal)));
  const merchandise = remaining.reduce((s, c) => s + c, 0);
  let deliveryLeft = Math.max(0, toCents(deliveryFee));
  const applied: AppliedPromotion[] = [];
  for (const c of claims) {
    const perLine = lines.map((_, i) => {
      const take = Math.min(remaining[i], Math.max(0, toCents(c.lineAmounts?.[i] ?? 0)));
      remaining[i] -= take;
      return take;
    });
    const delivery = Math.min(deliveryLeft, Math.max(0, toCents(c.deliveryDiscount ?? 0)));
    deliveryLeft -= delivery;
    const lineCents = perLine.reduce((s, x) => s + x, 0);
    if (lineCents === 0 && delivery === 0) continue;
    applied.push({
      promotionId: c.promotionId, code: c.code ?? null, nameEn: c.nameEn, nameAr: c.nameAr ?? "", type: c.type,
      lineAmounts: perLine.map(fromCents), lineDiscount: fromCents(lineCents), deliveryDiscount: fromCents(delivery),
    });
  }
  const lineDiscounts = lines.map((l, i) => Math.max(0, toCents(l.lineTotal)) - remaining[i]);
  const deliveryDiscount = Math.max(0, toCents(deliveryFee)) - deliveryLeft;
  return {
    merchandiseSubtotal: fromCents(merchandise),
    applied,
    lineDiscounts: lineDiscounts.map(fromCents),
    deliveryDiscount: fromCents(deliveryDiscount),
    discountTotal: fromCents(lineDiscounts.reduce((s, c) => s + c, 0) + deliveryDiscount),
    coupon: null,
    freeDelivery: null,
  };
}

/**
 * The lowest automatic free-delivery threshold live right now, or null —
 * what the cart's progress bar counts toward (spec §10).
 */
export function liveFreeDeliveryThreshold(rules: PromotionRule[], ctx: RuleContext): number | null {
  const live = rules
    .filter((r) => r.code === null && r.type === "free_delivery" && r.minSubtotal !== null && ruleUnavailability(r, ctx) === null)
    .map((r) => Number(r.minSubtotal));
  return live.length > 0 ? Math.min(...live) : null;
}

const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * A replayed sale's `appliedPromotions`, shape-checked without ever refusing
 * the sale (the iron rule: the customer has paid). An entry that cannot be
 * read is dropped — the sale then records less discount than the till gave,
 * which `promotion.replay_drift` and the till-vs-server total make visible.
 */
export function sanitizeAppliedPromotions(raw: unknown, lineCount: number): AppliedPromotion[] {
  if (!Array.isArray(raw)) return [];
  const types: PromotionType[] = ["percentage", "fixed", "free_delivery", "buy_x_get_y"];
  return raw.flatMap((r): AppliedPromotion[] => {
    const p = (r ?? {}) as Record<string, unknown>;
    if (typeof p.promotionId !== "string" || !types.includes(p.type as PromotionType)) return [];
    if (!Array.isArray(p.lineAmounts) || p.lineAmounts.length !== lineCount || !p.lineAmounts.every(isFiniteNum)) return [];
    const lineAmounts = (p.lineAmounts as number[]).map((a) => Math.max(0, a));
    return [{
      promotionId: p.promotionId,
      code: typeof p.code === "string" ? p.code : null,
      nameEn: typeof p.nameEn === "string" ? p.nameEn : "",
      nameAr: typeof p.nameAr === "string" ? p.nameAr : "",
      type: p.type as PromotionType,
      lineAmounts,
      lineDiscount: lineAmounts.reduce((s, a) => s + a, 0),
      deliveryDiscount: isFiniteNum(p.deliveryDiscount) ? Math.max(0, p.deliveryDiscount) : 0,
    }];
  });
}
