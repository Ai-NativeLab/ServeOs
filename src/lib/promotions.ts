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
 *   automatic buy X get Y → automatic quantity offers → automatic
 *   percentage → automatic fixed → automatic free delivery → the coupon
 *   (at most one).
 * A bundle's component lines (`bundled`) take part only in whole-cart rules
 * (conversion spec §1): the bundle price is already the deal.
 * Within a step rules run in id order, except buy X get Y: those run best for
 * the customer first, and a unit one of them rewarded or counted as a
 * purchase is never used by another (the coupon's included). Every threshold
 * is judged against the merchandise subtotal — the cart before any promotion.
 */
import { PROMOTION_TYPES, normalizeCouponCode, ruleUnavailability, type PromotionRule, type PromotionType, type RuleContext, type RuleUnavailability } from "./promotion-rules";

export type PromotionLine = {
  productId: string;
  /** The line's effective unit price (sale price + modifiers). */
  unitPrice: number;
  quantity: number;
  /** The line's amount BEFORE promotions — `computeLineTotal(line)`, i.e.
   *  after its manual POS line discount. Passed in rather than recomputed so
   *  a replayed line's snapshot total is honoured as-is. */
  lineTotal: number;
  /** A bundle line, or one of a bundle's component lines (conversion spec
   *  §1): eligible only for whole-cart rules — never a scoped rule, buy X
   *  get Y or a quantity offer. */
  bundled?: boolean;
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

const TYPE_RANK: Record<PromotionType, number> = { buy_x_get_y: 0, quantity_tiers: 1, percentage: 2, fixed: 3, free_delivery: 4 };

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
/** Whether a rule scoped to `set` reaches this line: a bundle line only
 *  through a whole-cart rule (conversion spec §1). */
const reaches = (set: string[] | null, line: PromotionLine) => set === null || (!line.bundled && set.includes(line.productId));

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

/** The units still free for a buy-X-get-Y offer, cheapest first (ties: line
 *  index) — the same order on every evaluator. `available` is per line: a unit
 *  another buy-X-get-Y offer already rewarded or counted is not offered again. */
function unitsOf(lines: PromotionLine[], set: string[] | null, available: number[]): Unit[] {
  const units: Unit[] = [];
  lines.forEach((l, i) => {
    // Bundles never take part in buy X get Y, even a whole-cart one.
    if (l.bundled || !inSet(set, l.productId)) return;
    const cents = toCents(l.unitPrice);
    for (let q = 0; q < available[i]; q++) units.push({ line: i, cents });
  });
  return units.sort((a, b) => a.cents - b.cents || a.line - b.line);
}

/**
 * Buy X get Y (spec §4): which units are rewarded, and which units the offer
 * USES (rewards plus the qualifying purchases), as counts per line. A used
 * unit is spent: no other buy-X-get-Y offer may reward it or count it.
 */
function bxgyRewards(rule: PromotionRule, lines: PromotionLine[], available: number[]): { rewards: number[]; used: number[] } {
  const x = rule.buyQuantity ?? 0;
  const y = rule.getQuantity ?? 0;
  const rewards = lines.map(() => 0);
  const used = lines.map(() => 0);
  if (x < 1 || y < 1) return { rewards, used };
  let rewarded: Unit[];
  let qualifying: Unit[];
  if (rule.getProductIds === null) {
    const eligible = unitsOf(lines, rule.productIds, available);
    const groups = Math.floor(eligible.length / (x + y));
    rewarded = eligible.slice(0, groups * y);
    qualifying = eligible.slice(groups * y, groups * (x + y));
  } else {
    const gets = unitsOf(lines, rule.getProductIds, available);
    const buys = unitsOf(lines, rule.productIds, available);
    let k = Math.min(gets.length, y * Math.floor(buys.length / x));
    for (; k > 0; k--) {
      const chosen = gets.slice(0, k);
      const chosenFromBuySet = chosen.filter((u) => inSet(rule.productIds, lines[u.line].productId)).length;
      if (k <= y * Math.floor((buys.length - chosenFromBuySet) / x)) break;
    }
    rewarded = gets.slice(0, k);
    // The purchases those rewards need, cheapest first, never a rewarded unit.
    const rewardedPerLine = lines.map((_, i) => rewarded.filter((u) => u.line === i).length);
    const needed = x * Math.ceil(k / y);
    qualifying = [];
    for (const u of buys) {
      if (qualifying.length >= needed) break;
      if (rewardedPerLine[u.line] > 0) { rewardedPerLine[u.line] -= 1; continue; }
      qualifying.push(u);
    }
  }
  for (const u of rewarded) { rewards[u.line] += 1; used[u.line] += 1; }
  for (const u of qualifying) used[u.line] += 1;
  return { rewards, used };
}

type RuleDiscount = { perLine: number[]; delivery: number; used: number[]; rewards?: number[] };

const sumCents = (xs: number[]) => xs.reduce((s, c) => s + c, 0);

/** One rule's discount in cents, per line and on delivery, against what is left. */
function discountFor(
  rule: PromotionRule, lines: PromotionLine[], remaining: number[], deliveryLeft: number, available: number[],
): RuleDiscount {
  const none = { perLine: lines.map(() => 0), delivery: 0, used: lines.map(() => 0) };
  switch (rule.type) {
    case "free_delivery":
      return { ...none, delivery: deliveryLeft };
    case "buy_x_get_y": {
      const bp = basisPoints(rule.value ?? "100");
      const { rewards, used } = bxgyRewards(rule, lines, available);
      return {
        ...none,
        used,
        rewards,
        perLine: lines.map((l, i) => Math.min(remaining[i], rewards[i] * percentOf(toCents(l.unitPrice), bp))),
      };
    }
    case "percentage":
    case "fixed": {
      const weights = lines.map((l, i) => (reaches(rule.productIds, l) ? remaining[i] : 0));
      const eligible = weights.reduce((s, w) => s + w, 0);
      const amount = rule.type === "percentage"
        ? percentOf(eligible, basisPoints(rule.value))
        : Math.min(toCents(Number(rule.value ?? "0")), eligible);
      return { ...none, perLine: allocateCents(amount, weights) };
    }
    case "quantity_tiers":
      // Automatic only, and evaluated in its own step (quantityDiscount):
      // as a coupon it takes nothing.
      return none;
  }
}

/**
 * A quantity offer (conversion spec §2): per listed product, the highest tier
 * its total quantity reaches applies to every unit of it. A product an
 * earlier (lower id) quantity offer already owns is skipped — one quantity
 * offer per product. Units a buy-X-get-Y offer rewarded count toward the tier
 * (the shopper took them) but never lose an amount-off a second time.
 */
function quantityDiscount(
  rule: PromotionRule, lines: PromotionLine[], remaining: number[], rewarded: number[], owned: Set<string>,
): RuleDiscount {
  const perLine = lines.map(() => 0);
  const tiers = [...(rule.tiers ?? [])].sort((a, b) => a.minQuantity - b.minQuantity);
  for (const productId of new Set(rule.productIds ?? [])) {
    if (owned.has(productId)) continue;
    owned.add(productId);
    const idx = lines.flatMap((l, i) => (!l.bundled && l.productId === productId ? [i] : []));
    const quantity = idx.reduce((s, i) => s + Math.max(0, Math.floor(lines[i].quantity)), 0);
    const tier = tiers.filter((t) => t.minQuantity <= quantity).pop();
    if (!tier) continue;
    if (tier.kind === "percent") {
      const weights = idx.map((i) => remaining[i]);
      const amount = percentOf(sumCents(weights), basisPoints(tier.value));
      allocateCents(amount, weights).forEach((c, k) => { perLine[idx[k]] += c; });
    } else {
      const each = Math.max(0, toCents(Number(tier.value)));
      for (const i of idx) {
        const paidUnits = Math.max(0, Math.floor(lines[i].quantity) - rewarded[i]);
        perLine[i] = Math.min(remaining[i], each * paidUnits);
      }
    }
  }
  return { perLine, delivery: 0, used: lines.map(() => 0) };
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

  // Units a buy-X-get-Y offer has rewarded or counted as a purchase are spent
  // for every other buy-X-get-Y offer, the coupon's included (review #4).
  const available = lines.map((l) => Math.max(0, Math.floor(l.quantity)));
  // Units a buy-X-get-Y offer gave away, per line — a quantity offer's amount
  // off each unit skips them (conversion spec §2).
  const rewarded = lines.map(() => 0);

  const commit = (rule: PromotionRule, d: RuleDiscount): boolean => {
    const lineCents = sumCents(d.perLine);
    if (lineCents === 0 && d.delivery === 0) return false;
    d.perLine.forEach((c, i) => { remaining[i] -= c; });
    d.used.forEach((u, i) => { available[i] -= u; });
    d.rewards?.forEach((u, i) => { rewarded[i] += u; });
    deliveryLeft -= d.delivery;
    applied.push({
      promotionId: rule.id, code: rule.code, nameEn: rule.nameEn, nameAr: rule.nameAr, type: rule.type,
      lineAmounts: d.perLine.map(fromCents), lineDiscount: fromCents(lineCents), deliveryDiscount: fromCents(d.delivery),
    });
    return true;
  };
  const apply = (rule: PromotionRule): boolean => commit(rule, discountFor(rule, lines, remaining, deliveryLeft, available));

  const automatic = ordered.filter((r) => r.code === null && ruleUnavailability(r, ctx) === null && meetsMinimum(r));

  // Step 2 — automatic buy X get Y, BEST FOR THE CUSTOMER FIRST: each round
  // applies the offer that would take the most off right now (ties: lower
  // id), then the rest are judged again on the units it left.
  let pending = automatic.filter((r) => r.type === "buy_x_get_y");
  while (pending.length > 0) {
    let best: { rule: PromotionRule; d: RuleDiscount; cents: number } | null = null;
    for (const rule of pending) {
      const d = discountFor(rule, lines, remaining, deliveryLeft, available);
      const cents = sumCents(d.perLine);
      if (best === null || cents > best.cents) best = { rule, d, cents };
    }
    if (best === null || best.cents === 0) break;
    commit(best.rule, best.d);
    const chosen = best.rule;
    pending = pending.filter((r) => r !== chosen);
  }

  // Step 2b — automatic quantity offers, in id order; the first to list a
  // product owns it (conversion spec §2).
  const owned = new Set<string>();
  for (const rule of automatic) {
    if (rule.type === "quantity_tiers") commit(rule, quantityDiscount(rule, lines, remaining, rewarded, owned));
  }

  // Steps 3–5, in type then id order.
  for (const rule of automatic) {
    if (rule.type !== "buy_x_get_y" && rule.type !== "quantity_tiers") apply(rule);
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

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);

/**
 * A replayed sale's `appliedPromotions`, shape-checked without ever refusing
 * the sale (the iron rule: the customer has paid). An entry that cannot be
 * read is dropped. What survives is only a CLAIM: replay recomputes each
 * claimed promotion's amount from the real rule (review #3).
 */
export function sanitizeAppliedPromotions(raw: unknown, lineCount: number): AppliedPromotion[] {
  if (!Array.isArray(raw)) return [];
  const types: readonly PromotionType[] = PROMOTION_TYPES;
  return raw.flatMap((r): AppliedPromotion[] => {
    const p = (r ?? {}) as Record<string, unknown>;
    // A promotion id that is not a UUID can name no promotion — and handed to a
    // uuid column it would fail the whole event, halting the till's queue.
    if (typeof p.promotionId !== "string" || !UUID_RE.test(p.promotionId) || !types.includes(p.type as PromotionType)) return [];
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
