import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, inArray, isNull, notInArray, sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { requireFeature, incrementUsage } from "@/server/entitlements/service";
import { getCheckoutPricing, getAllowNegativeStock } from "@/server/tenancy/settings";
import { deductForOrderLine, reverseOrderDeductions } from "@/server/inventory/service";
import { computeLineTotal, totalsAfterPromotions } from "@/lib/order-totals";
import { allocateBundleLine, effectiveBundlePrice } from "@/lib/bundles";
import { loadBundleDefinitionsTx, type BundleDefinition } from "@/server/catalog/bundles";
import { evaluatePromotions, type AppliedPromotion, type PromotionEvaluation, type PromotionLine } from "@/lib/promotions";
import { loadPromotionRulesTx, loadClaimedRulesTx, asRungAtTill } from "@/server/promotions/service";
import { recordPromotionUses, releasePromotionUses } from "@/server/promotions/redeem";
import { CouponRejectedError, PromotionChangedError } from "@/server/promotions/errors";
import { computeDimensionalUnitPrice } from "@/server/catalog/dimensional-pricing";
import { isDimensionalUom } from "@/server/catalog/uom";
import { customers } from "@/server/customers/schema";
import { prescriptions } from "@/server/prescriptions/schema";
import { isBranchOrderableAt, isWithinSchedulingHorizon, MIN_LEAD_MINUTES } from "@/server/branches/slots";
import { getTenantById } from "@/server/tenancy";
import { branches, deliveryAreas } from "@/server/branches/schema";
import { products, modifierGroups, modifierOptions, branchProductAvailability, productVariants } from "@/server/catalog/schema";
import { InvalidVariantError } from "@/server/catalog/errors";
import { getCapabilities, type VerticalId } from "@/server/verticals";
import { isMethodEnabled } from "@/server/payments/offline/methods";
import { PaymentMethodNotEnabledError, InvalidProofError, PaymentAlreadyResolvedError } from "@/server/payments/offline";
import { findClaimableProof, markProofAttached } from "@/server/payments/offline/proof-upload";
import { assertFinite } from "@/shared/errors";
import { conversionEvents, orderLinks } from "@/server/conversion/schema";
import { orders, orderItems, orderItemBundles, orderStatusEvents, type SelectedModifier, type Order, type OrderWithItems, type OrderDetail, type OrderStatus, type OrderPaymentMethod } from "./schema";
import { canTransition } from "./state-machine";
// OutOfStockError is raised in TWO deliberate layers: the early per-line check
// below refuses before totals/inserts (better errors, no wasted work), and the
// inventory FIFO deduction re-checks inside this same transaction as a backstop
// against stock changing between menu render and checkout.
import { isValidCustomerPhone, normalizePhone } from "@/lib/phone";
import { OrderValidationError, PrescriptionRequiredError, InvalidPhoneError, BranchNotAcceptingOrdersError, AreaNotDeliverableError, MinimumOrderNotMetError, OrderNotFoundError, InvalidTransitionError, InvalidScheduleError, TotalMismatchError, PaymentNotVerifiedError, OutOfStockError } from "./errors";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { publishTenantEvent } from "@/server/realtime/publish";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { enqueueStatusUpdate } from "@/server/whatsapp/status-updates";
import { PRESCRIPTION_CLAIM_MAX_AGE_MS } from "@/server/prescriptions/service";
import type { AuditActorType } from "@/server/audit/canonical";

export type PlaceOrderLine = {
  productId: string;
  variantId?: string;
  quantity: number;
  selectedOptionIds: string[];
  discountAmount?: number;
  discountReason?: string;
  note?: string;
  /** P4: required when the product is dimensional (unitOfMeasure set),
   *  rejected when it isn't — never silently ignored either way. */
  dimensions?: { lengthMm?: number; widthMm?: number; thicknessMm?: number };
  /** The line was added from a cross-sell suggestion (conversion spec §4):
   *  recorded in `conversion_events` for the uptake report, nothing else. */
  origin?: "cross_sell";
};
/** One modifier selection as the till itself recorded it — ids AND names,
 *  because a replayed line may resolve against a catalog where the id no
 *  longer exists but the name is still what the receipt must show. */
export type LineSnapshotModifier = {
  groupId: string;
  optionId: string;
  groupNameEn: string;
  groupNameAr: string;
  optionNameEn: string;
  optionNameAr: string;
  priceDelta: number;
};

/**
 * The till's own record of what a line was worth, carried by a replayed sale
 * event (`PlaceOrderInput.replay`). This is the fallback source of truth per
 * the offline-sync design: when live-catalog resolution fails (product
 * unpublished/deleted, variant/option missing) or the live price disagrees
 * with what's here, the order records THESE names/prices instead of the live
 * ones. `unitPrice` is the effective per-unit price the till charged —
 * post-modifiers/post-variant, the same quantity `computeLineTotal` would
 * multiply — not the bare product base price.
 */
export type LineSnapshot = {
  productId: string;
  productNameEn: string;
  productNameAr: string;
  variantId?: string;
  variantNameEn?: string;
  variantNameAr?: string;
  modifiers?: LineSnapshotModifier[];
  unitPrice: number;
  quantity: number;
  lineTotal: number;
  discountAmount?: number;
};

export type PlaceOrderInput = {
  branchId: string;
  fulfillmentType: "pickup" | "delivery";
  customerName: string;
  customerPhone: string;
  /**
   * OPTIONAL, and for ONE purpose: sending the customer their own ETA fiscal
   * document for this order (`@/server/fiscal/customer-email`). The column it
   * lands in carries the full contract — `orders.customerEmail` — and that
   * contract forbids every other use, because no consent flag exists to refuse
   * one on its behalf. Read it before adding a second caller.
   */
  customerEmail?: string;
  notes?: string;
  /** The storefront language the order was placed in; recorded on the order. */
  locale?: "en" | "ar";
  areaId?: string;
  addressText?: string;
  /** ISO 8601. Absent/undefined = ASAP. */
  scheduledFor?: string;
  lines: PlaceOrderLine[];
  now?: Date;
  paymentMethod?: OrderPaymentMethod;
  paymentReference?: string;
  /**
   * The id `/api/payment-proof` returned for the receipt this shopper just
   * uploaded. An id, never a path or URL: the order can only ever point at an
   * object the upload endpoint itself stored for THIS store — which is what
   * the old free-text `paymentProofUrl` (and its `sanitizeProofUrl` check)
   * could only approximate. Unknown, foreign, stale or already-used ids are
   * ignored; the receipt is informational, never authoritative.
   */
  paymentProofId?: string;
  channel?: "web" | "pos" | "whatsapp";
  cashierUserId?: string;
  /** Server-resolved from the customer session — NEVER accepted from a client body. */
  customerId?: string;
  /**
   * The prescription uploaded for THIS basket (#187 review). When set, exactly
   * this script is claimed; validated against the customer + pending +
   * unattached, so a client cannot attach someone else's or an already-used
   * script. The newest-fresh inference below becomes a fallback for callers
   * that don't send the id.
   */
  prescriptionId?: string;
  orderDiscountAmount?: number;
  orderDiscountReason?: string;
  /** What the client displayed. Compared, never trusted. */
  expectedTotal?: number;
  /** A coupon code the shopper (or cashier) entered. Refused with a named
   *  reason (`coupon_*`) when it cannot apply — never silently dropped. */
  couponCode?: string;
  /**
   * The total promotion discount (lines + delivery) the client displayed.
   * Compared, never trusted: a difference refuses the order as
   * `promotion_changed` before anything is written. Undefined = not checked
   * (callers that send `expectedTotal` are covered by that instead).
   */
  expectedPromotionDiscount?: number;
  /**
   * The promotions (ids) the storefront showed as applied. Compared as a set,
   * never trusted: an offer that started, ended, ran out or stopped matching
   * between render and placement refuses the order as `promotion_changed`.
   * Ids rather than amounts on purpose — a browser cart can hold stale unit
   * prices (localStorage), and an amount check would then refuse the order
   * forever even after the page re-reads the live offers.
   */
  expectedPromotionIds?: string[];
  /**
   * A post-purchase order linked to a PENDING order of the same branch and
   * fulfilment (conversion spec §4): it rides the first order's delivery, so
   * no delivery fee is charged and the area minimum does not apply. Checked
   * inside this transaction; only server code sets it (never a request body).
   */
  linkedTo?: { orderId: string };
  audit?: { fingerprint: AuditFingerprint; actorUserId?: string | null; actorType?: AuditActorType };
  /**
   * Till-wins replay (offline-sync design doc): the device is the authority
   * for what actually happened at its till while it was offline — the server
   * may flag, never veto. When set: `occurredAt` becomes `now` for the
   * orderability/scheduling check AND the order's `placedAt` (a till
   * reconnecting at 8:30am replaying last night's sales must not be refused
   * because the branch "isn't open yet"); the `expectedTotal`/TOTAL_MISMATCH
   * 409 is skipped entirely; and any line whose live resolution fails or
   * whose live price disagrees with `lineSnapshots[i]` is built from that
   * snapshot instead of throwing. `catalogVersion` (if known) travels into
   * the resulting `pos.replay.price_drift` audit event for diagnosis only.
   */
  replay?: {
    occurredAt: Date; lineSnapshots: LineSnapshot[]; catalogVersion?: number;
    /** The promotions the till applied, per line — authoritative on replay
     *  (spec §9): the customer paid what the till charged. */
    appliedPromotions?: AppliedPromotion[];
    /** The coupon use the online till claimed before the sale (review #1). */
    couponClaim?: { id: string; deviceId: string };
  };
  /** Runs inside the SAME transaction after the order is written. POS uses this
   *  to make tenders + receipt atomic with the order. Throwing rolls everything back. */
  onPlaced?: (tx: Parameters<Parameters<typeof withTenant>[1]>[0], placed: PlaceOrderResult) => Promise<void>;
};
export type PlaceOrderResult = {
  orderId: string;
  orderNumber: number;
  statusToken: string;
  total: number;
  /** Index-aligned with input.lines: each line's (first) order item. A
   *  bundle line becomes several items — its first component's id is here. */
  itemIds: string[];
  /** Every order item each input line became (conversion spec §3). */
  itemIdsByLine: string[][];
};

/**
 * Round to 2 decimals and format as a numeric string for Postgres.
 *
 * Throws on a non-finite input. `(Math.round(NaN * 100) / 100).toFixed(2)` is
 * the string "NaN", and Postgres `numeric` accepts that literal — as it does
 * "Infinity" — so the bad value persists into a currency column, poisons every
 * SUM it joins, and has no repair path in any screen.
 *
 * This is the LAST line of defence, not the first. Every caller validates its
 * own numbers and keeps doing so, because a guard at the service boundary can
 * say `qtyOrdered must be a positive finite number (got NaN)` while this can
 * only say that something upstream was wrong. The point is that a MISSED guard
 * now fails loudly instead of writing permanent poison: review found two such
 * misses in purchasing alone after the last round of per-caller fixes, which is
 * why the invariant moved to the one function they all pass through.
 *
 * Takes a `number` only: a numeric STRING (a column read straight from the
 * DB) is rejected too, since `Number.isFinite` does not coerce. Convert with
 * `Number()` first. `-0` formats as "0.00".
 */
export function money(n: number): string {
  assertFinite(n, "money");
  return (Math.round(n * 100) / 100).toFixed(2);
}

/**
 * The same deliberately-loose test `@/app/subscribe/enquiry-input` uses, and
 * loose for the same stated reason: it validates just enough to keep the mail
 * provider from rejecting the send, not enough to adjudicate RFC 5322. Copied
 * rather than imported — that module is a public marketing form's input parser
 * and this is the ordering domain; a shared "email rules" module is worth
 * having the moment a third caller appears, and not before.
 *
 * 254 is the addressable maximum, matching that module's `FIELD_LIMITS.email`.
 */
function isEmailShaped(email: string): boolean {
  return email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email);
}

export async function placeOrder(tenantId: string, input: PlaceOrderInput): Promise<PlaceOrderResult> {
  if (!input.lines || input.lines.length === 0) throw new OrderValidationError("empty cart");
  if (!input.customerName.trim() || !input.customerPhone.trim()) throw new OrderValidationError("missing customer details");

  const tenant = await getTenantById(tenantId);
  const country = tenant?.country ?? "EG";
  // #173: country mobile rule. Two deliberate exemptions (#187 review):
  //   • POS walk-in sentinel — the till sells to anonymous customers.
  //   • WhatsApp — customerPhone IS the Meta-verified wa_id the merchant is
  //     chatting with; reachability is guaranteed by the channel, and a
  //     refusal here dead-letters a CONFIRMED order (recordInbound already
  //     committed, so retries dedupe into silence).
  const allowWalkInSentinel = input.channel === "pos";
  const whatsappVerifiedNumber = input.channel === "whatsapp";
  if (!whatsappVerifiedNumber && !isValidCustomerPhone(input.customerPhone, country, { allowWalkInSentinel })) {
    throw new InvalidPhoneError(country);
  }

  const paymentMethod = input.paymentMethod ?? "cash";
  let paymentStatus: "unpaid" | "pending_verification" = "unpaid";
  let paymentReference: string | null = null;
  if (paymentMethod !== "cash") {
    if (!(await isMethodEnabled(tenantId, paymentMethod))) throw new PaymentMethodNotEnabledError(paymentMethod);
    if (!input.paymentReference?.trim()) throw new InvalidProofError();
    paymentStatus = "pending_verification";
    paymentReference = input.paymentReference.trim();
  }

  await requireFeature(tenantId, "online_ordering");
  const pricing = await getCheckoutPricing(tenantId);
  // Replay: every time-dependent check evaluates as of the till's own clock,
  // not whenever the reconnect happens to land.
  const now = input.replay?.occurredAt ?? input.now ?? new Date();

  if (!tenant) throw new OrderValidationError("unknown tenant");
  // EG ONLY. The address exists for one purpose — the customer's own ETA
  // document (see `orders.customerEmail`) — so any other tenant neither stores
  // nor validates it: a stray field from an old form or a hand-written client
  // is dropped, and the order behaves exactly as it did before the field
  // existed. (Country, not activation: an EG tenant mid-onboarding still files
  // these orders once active — the sweep adopts them — and the copy goes here.)
  //
  // SHAPE ONLY, and only when one was given — an absent email is the normal
  // case, not an error (a tax receipt is the seller's obligation to FILE, not
  // the buyer's to receive). The check exists so a typo becomes a 422 the
  // customer can still fix at checkout rather than a provider rejection
  // recorded on a fiscal row hours later, where nobody can act on it.
  const customerEmail = tenant.country === "EG" ? input.customerEmail?.trim() || null : null;
  if (customerEmail && !isEmailShaped(customerEmail)) throw new OrderValidationError("invalid email");
  const tz = tenant.timezone;
  const caps = getCapabilities(tenant.vertical as VerticalId);
  // Resolved outside the transaction: it is a tenant policy, not per-line state.
  // Restaurants default to true so a kitchen is never blocked at the till;
  // retail defaults to false so a shortfall still refuses the sale.
  //
  // Replay overrides the policy: the goods physically left the counter while
  // the till was offline, so refusing the sale because the web channel sold
  // the same stock meanwhile would veto a fact rather than record it. The
  // shortfall still goes through the existing negative-on-hand + notification
  // path — it is reported, just not used to reject the sale.
  const allowNegative = caps.inventory && (Boolean(input.replay) || await getAllowNegativeStock(tenantId));
  // #167 early out-of-stock refusal (#187 review) — channel-dependent, because
  // allowNegativeStock exists so a KITCHEN is never blocked at the till, not so
  // a customer can order what the storefront itself shows as sold out:
  //   • web / WhatsApp — always refuse a tracked line at zero stock;
  //   • live POS       — honour the tenant's allowNegative policy;
  //   • POS replay     — never refuse: the sale physically happened.
  // The inventory FIFO deduction below still applies `allowNegative` on every
  // channel as the transactional backstop.
  const channel = input.channel ?? "web";
  const refuseOutOfStock = input.replay ? false : channel === "pos" ? !allowNegative : true;

  let scheduledFor: Date | null = null;
  if (input.scheduledFor !== undefined) {
    const at = new Date(input.scheduledFor);
    if (Number.isNaN(at.getTime())) throw new InvalidScheduleError("unparseable");
    if (at.getTime() < now.getTime() + MIN_LEAD_MINUTES * 60_000) throw new InvalidScheduleError("too_soon");
    if (!isWithinSchedulingHorizon(tz, now, at)) throw new InvalidScheduleError("too_far");
    scheduledFor = at;
  }

  const result = await withTenant(tenantId, async (tx) => {
    // 1. Branch + orderability
    const [branch] = await tx.select().from(branches).where(eq(branches.id, input.branchId)).limit(1);
    if (!branch) throw new OrderValidationError("unknown branch");
    if (scheduledFor) {
      if (!isBranchOrderableAt(branch, tz, scheduledFor)) throw new InvalidScheduleError("closed_at_time");
    } else if (!isBranchOrderableAt(branch, tz, now)) {
      throw new BranchNotAcceptingOrdersError();
    }

    // 2. Validate each line against the catalog; build snapshots.
    // The merchandise subtotal M (conversion spec §1), in whole piastres: a
    // bundle's component totals summed as floats can land a hair under the
    // area minimum they actually meet (10.20 + 5.10 = 15.299999…).
    let subtotalCents = 0;
    // P3: does this cart contain anything prescription-only? Only meaningful
    // where the vertical actually reviews scripts — a retail tenant with a
    // stray flag is untouched. Only ever set from a LIVE product row — a line
    // that fell back to its replay snapshot has no live row to ask, so Rx
    // gating can't see it; out of scope for till-wins (no replayed cart is
    // expected to carry prescription items today).
    let hasRxLine = false;
    const itemsToInsert: Array<{ productId: string; variantId: string | null; variantNameEn: string | null; variantNameAr: string | null; nameEn: string; nameAr: string; unitBasePrice: string; quantity: number; lineTotal: string; discountAmount: string; selectedModifiers: SelectedModifier[]; dimensions: PlaceOrderLine["dimensions"] | null }> = [];
    // Till-wins bookkeeping (replay only, stays empty on a live order): every
    // line whose live resolution failed outright — unpublished/deleted
    // product, missing variant/option. Price-only disagreement (live
    // resolved fine, just to a different number) is NOT an entity miss, so
    // it doesn't appear here — see anyDrift for that half of the picture.
    const missingEntities: Array<{ lineIndex: number; productId: string; variantId?: string; reason: string }> = [];
    let anyDrift = false;
    // Bundle lines whose till price disagreed with the live effective bundle
    // price (conversion spec §3): booked at the till's price, listed here so
    // the drift event says which line moved and by how much.
    const driftedLines: Array<{ lineIndex: number; productId: string; tillUnitPrice: number; liveUnitPrice: number }> = [];

    /** Resolves ONE line against the live catalog — unchanged from the
     *  pre-replay behavior. Throws OrderValidationError/InvalidVariantError
     *  for anything the catalog can't stand behind right now; the caller
     *  below decides whether that's fatal (a live order) or a fallback to
     *  the till's own snapshot (replay). */
    const resolveLiveLine = async (line: PlaceOrderLine) => {
      const [product] = await tx.select().from(products).where(and(eq(products.id, line.productId), eq(products.isPublished, true))).limit(1);
      if (!product) throw new OrderValidationError("product unavailable");
      // #167 early refusal (policy: `refuseOutOfStock`, above). Variant lines
      // are judged by the variant's own stock check below.
      if (refuseOutOfStock && !line.variantId && product.trackStock && (product.stockQuantity ?? 0) <= 0) {
        throw new OutOfStockError(product.nameEn, product.nameAr);
      }

      const [avail] = await tx.select().from(branchProductAvailability)
        .where(and(eq(branchProductAvailability.branchId, input.branchId), eq(branchProductAvailability.productId, product.id))).limit(1);
      if (avail && !avail.isAvailable) throw new OrderValidationError("product unavailable at branch");
      const effectiveBase = avail?.priceOverride ?? product.basePrice;

      const requiresRxReview = Boolean(product.requiresPrescription && caps.pharmacistReview);

      let unit: number;
      let selected: Array<typeof modifierOptions.$inferSelect> = [];
      let groups: Array<typeof modifierGroups.$inferSelect> = [];
      let variantId: string | null = null;
      let variantNameEn: string | null = null;
      let variantNameAr: string | null = null;

      if (product.unitOfMeasure && isDimensionalUom(product.unitOfMeasure)) {
        // Dimensional product (P4): basePrice is price-per-unit-of-measure
        // (decision T2), never a fixed each-price — variants/modifiers don't
        // apply to a cut-list line in v1.
        if (line.variantId || line.selectedOptionIds.length > 0) {
          throw new OrderValidationError("variants/modifiers not supported on a dimensional line");
        }
        if (!line.dimensions) throw new OrderValidationError("dimensions required for this product");
        try {
          unit = computeDimensionalUnitPrice(Number(effectiveBase), product.unitOfMeasure, line.dimensions);
        } catch (e) {
          throw new OrderValidationError(e instanceof Error ? e.message : "invalid dimensions");
        }
      } else if (line.dimensions) {
        // Never silently ignore dimensions on a product that isn't priced by them.
        throw new OrderValidationError("dimensions not applicable to this product");
      } else if (line.variantId) {
        if (line.selectedOptionIds.length > 0) throw new OrderValidationError("modifiers not allowed on variant lines");
        const [variant] = await tx.select().from(productVariants)
          .where(and(eq(productVariants.id, line.variantId), eq(productVariants.productId, product.id), eq(productVariants.isActive, true)))
          .limit(1);
        if (!variant) throw new InvalidVariantError();
        // Same policy as the product-level gate; a variant tracks stock when its
        // stockQuantity is set (null = untracked), the rule the storefront's
        // inStock flag uses.
        if (refuseOutOfStock && variant.stockQuantity !== null && variant.stockQuantity <= 0) {
          throw new OutOfStockError(variant.nameEn, variant.nameAr);
        }
        unit = Number(variant.price);
        variantId = variant.id;
        variantNameEn = variant.nameEn;
        variantNameAr = variant.nameAr;
      } else {
        groups = await tx.select().from(modifierGroups).where(eq(modifierGroups.productId, product.id));
        const groupIds = groups.map((g) => g.id);
        const opts = groupIds.length > 0
          ? await tx.select().from(modifierOptions).where(inArray(modifierOptions.modifierGroupId, groupIds))
          : [];
        const optById = new Map(opts.map((o) => [o.id, o]));

        // Dedupe first: a crafted request could repeat an option id to inflate the
        // per-group count (bypassing maxSelections) and double-charge its priceDelta.
        selected = [...new Set(line.selectedOptionIds)].map((id) => {
          const o = optById.get(id);
          if (!o) throw new OrderValidationError("invalid modifier selection");
          return o;
        });
        for (const g of groups) {
          const count = selected.filter((o) => o.modifierGroupId === g.id).length;
          if (g.required && count < Math.max(1, g.minSelections)) throw new OrderValidationError("required modifier missing");
          // minSelections only binds once the (optional) group has at least one
          // pick; an untouched optional group is allowed.
          if (count > 0 && count < g.minSelections) throw new OrderValidationError("too few modifier selections");
          if (count > g.maxSelections) throw new OrderValidationError("too many modifier selections");
        }

        const modifiersTotal = selected.reduce((s, o) => s + Number(o.priceDelta), 0);
        unit = Number(effectiveBase) + modifiersTotal;
      }

      // Stock is no longer decremented here. The flat integer counter is replaced
      // by the append-only ledger, and deduction happens in one pass after the
      // order items exist (below) so each movement can cite its order-item id.

      const lineDiscount = Math.min(
        Math.max(0, line.discountAmount ?? 0),
        Math.round(unit * line.quantity * 100) / 100,
      );
      const lineTotal = computeLineTotal({ unitPrice: unit, quantity: line.quantity, discountAmount: lineDiscount });

      const snapshot: SelectedModifier[] = selected.map((o) => {
        const g = groups.find((gg) => gg.id === o.modifierGroupId)!;
        return { groupNameEn: g.nameEn, groupNameAr: g.nameAr, optionNameEn: o.nameEn, optionNameAr: o.nameAr, priceDelta: o.priceDelta };
      });

      const row = {
        productId: product.id, variantId, variantNameEn, variantNameAr, nameEn: product.nameEn, nameAr: product.nameAr,
        // A dimensional line has no separate modifier breakdown to show — like a
        // variant, its computed per-piece price IS the unit price, not the raw
        // per-UoM rate. Non-dimensional/non-variant lines keep storing the base
        // (modifiers appear separately in selectedModifiers).
        unitBasePrice: (variantId || product.unitOfMeasure) ? String(unit) : String(effectiveBase),
        quantity: line.quantity, lineTotal: money(lineTotal),
        discountAmount: money(lineDiscount), selectedModifiers: variantId ? [] : snapshot,
        dimensions: product.unitOfMeasure ? (line.dimensions ?? null) : null,
      };
      return { row, unit, lineTotal, requiresRxReview };
    };

    /** Builds the item-insert row straight from the till's own record of the
     *  line — the fallback source of truth on replay. Trusted wholesale:
     *  names, unit price, quantity, and line total all come from the
     *  snapshot, never from whatever (possibly missing, possibly repriced)
     *  live row exists. */
    const lineFromSnapshot = (snap: LineSnapshot) => ({
      productId: snap.productId, variantId: snap.variantId ?? null,
      variantNameEn: snap.variantNameEn ?? null, variantNameAr: snap.variantNameAr ?? null,
      nameEn: snap.productNameEn, nameAr: snap.productNameAr,
      unitBasePrice: String(snap.unitPrice),
      quantity: snap.quantity, lineTotal: money(snap.lineTotal),
      discountAmount: money(snap.discountAmount ?? 0),
      selectedModifiers: (snap.modifiers ?? []).map((m) => ({
        groupNameEn: m.groupNameEn, groupNameAr: m.groupNameAr,
        optionNameEn: m.optionNameEn, optionNameAr: m.optionNameAr, priceDelta: String(m.priceDelta),
      })),
      dimensions: null,
    });

    // Promotions (spec §3) start from each line as resolved: index-aligned
    // with itemsToInsert.
    const promotionLines: PromotionLine[] = [];
    // Which input line each item came from, and — for a bundle's components
    // (conversion spec §3) — which bundle; both index-aligned with itemsToInsert.
    const lineOfItem: number[] = [];
    const bundleOfItem: Array<{ bundleProductId: string; bundleLine: number; bundleQuantity: number; nameEn: string; nameAr: string; bundleDiscount: number } | null> = [];
    const bundleDefs = await loadBundleDefinitionsTx(tx, input.lines.map((l) => l.productId));

    /**
     * A bundle line (conversion spec §3): resolved as its components, each
     * through `resolveLiveLine` (availability, stock, price), then the bundle
     * price — never more than the parts — allocated across them by gross.
     * On replay, a live effective price that disagrees with the till's
     * snapshot loses: the components are allocated to the snapshot price.
     */
    const resolveBundleLine = async (line: PlaceOrderLine, def: BundleDefinition, snap: LineSnapshot | undefined) => {
      if (line.variantId || line.selectedOptionIds.length > 0 || line.dimensions) {
        throw new OrderValidationError("a bundle line carries no options");
      }
      const [product] = await tx.select().from(products).where(and(eq(products.id, line.productId), eq(products.isPublished, true))).limit(1);
      if (!product) throw new OrderValidationError("product unavailable");
      const [avail] = await tx.select().from(branchProductAvailability)
        .where(and(eq(branchProductAvailability.branchId, input.branchId), eq(branchProductAvailability.productId, product.id))).limit(1);
      if (avail && !avail.isAvailable) throw new OrderValidationError("product unavailable at branch");
      const bundlePrice = Number(avail?.priceOverride ?? product.basePrice);
      const parts = [];
      for (const c of def.components) {
        // A component that gained variants since the bundle was saved cannot
        // be sold as "the" component (a required group is refused by
        // resolveLiveLine itself): the bundle is unavailable (review #237).
        if (!c.variantId) {
          const [variant] = await tx.select({ id: productVariants.id }).from(productVariants)
            .where(and(eq(productVariants.productId, c.productId), eq(productVariants.isActive, true))).limit(1);
          if (variant) throw new OrderValidationError("a bundle component now needs a choice");
        }
        parts.push({
          live: await resolveLiveLine({ productId: c.productId, variantId: c.variantId ?? undefined, quantity: c.quantity * line.quantity, selectedOptionIds: [] }),
          perBundle: c.quantity,
        });
      }
      const priceParts = parts.map((p) => ({ unitPrice: p.live.unit, quantity: p.perBundle }));
      const liveUnitPrice = effectiveBundlePrice(bundlePrice, priceParts);
      const drifted = snap !== undefined && Math.abs(liveUnitPrice - snap.unitPrice) > 0.001;
      // Till wins (offline-sync design): the till's price is what the drawer
      // holds, so it is booked as it is — never capped at what the parts cost
      // now; components are priced up to carry it when it is above them.
      const alloc = drifted
        ? allocateBundleLine(priceParts, line.quantity, snap!.unitPrice, Math.max(0, line.discountAmount ?? 0), { tillWins: true })
        : allocateBundleLine(priceParts, line.quantity, bundlePrice, Math.max(0, line.discountAmount ?? 0));
      return {
        product, drifted, liveUnitPrice,
        parts: parts.map((p, k) => ({
          row: {
            ...p.live.row,
            unitBasePrice: alloc.unitPrices[k] === p.live.unit ? p.live.row.unitBasePrice : String(alloc.unitPrices[k]),
            discountAmount: money((Math.round(alloc.bundleDiscount[k] * 100) + Math.round(alloc.manualDiscount[k] * 100)) / 100),
            lineTotal: money(alloc.lineTotals[k]),
          },
          unit: alloc.unitPrices[k], quantity: p.perBundle * line.quantity, lineTotal: alloc.lineTotals[k],
          bundleDiscount: alloc.bundleDiscount[k], requiresRxReview: p.live.requiresRxReview,
        })),
      };
    };

    for (let i = 0; i < input.lines.length; i++) {
      const line = input.lines[i];
      if (!Number.isInteger(line.quantity) || line.quantity < 1) throw new OrderValidationError("bad quantity");

      const snap = input.replay?.lineSnapshots[i];
      let live: Awaited<ReturnType<typeof resolveLiveLine>> | null = null;
      let bundle: Awaited<ReturnType<typeof resolveBundleLine>> | null = null;
      let missingReason: string | null = null;
      const def = bundleDefs.get(line.productId);
      try {
        if (def) bundle = await resolveBundleLine(line, def, snap);
        else live = await resolveLiveLine(line);
      } catch (err) {
        // Live order (no replay): a catalog rejection is fatal, exactly as
        // before. Replay with no snapshot to fall back to is also fatal —
        // that is an ingestion-payload defect, not catalog drift, and
        // silently fabricating a line with no data would be worse than
        // refusing it.
        if (input.replay && snap && err instanceof OrderValidationError) {
          missingReason = err.detail;
        } else if (input.replay && snap && err instanceof InvalidVariantError) {
          missingReason = err.code;
        } else if (input.replay && snap && err instanceof OutOfStockError) {
          // Belt-and-braces: replay never takes the early stock refusal
          // (refuseOutOfStock is false), but should any stock refusal reach
          // here it must fall back to the snapshot rather than veto the sale.
          missingReason = err.code;
        } else {
          throw err;
        }
      }

      if (bundle) {
        for (const part of bundle.parts) {
          itemsToInsert.push(part.row);
          promotionLines.push({ productId: part.row.productId, unitPrice: part.unit, quantity: part.quantity, lineTotal: part.lineTotal, bundled: true });
          subtotalCents += Math.round(part.lineTotal * 100);
          lineOfItem.push(i);
          bundleOfItem.push({
            bundleProductId: bundle.product.id, bundleLine: i, bundleQuantity: line.quantity,
            nameEn: bundle.product.nameEn, nameAr: bundle.product.nameAr, bundleDiscount: part.bundleDiscount,
          });
          if (part.requiresRxReview) hasRxLine = true;
        }
        if (bundle.drifted) {
          anyDrift = true;
          driftedLines.push({ lineIndex: i, productId: line.productId, tillUnitPrice: snap!.unitPrice, liveUnitPrice: bundle.liveUnitPrice });
        }
        continue;
      }

      const priceDrifted = live !== null && snap !== undefined && Math.abs(live.unit - snap.unitPrice) > 0.001;
      if (live && !priceDrifted) {
        lineOfItem.push(i);
        bundleOfItem.push(null);
        itemsToInsert.push(live.row);
        promotionLines.push({ productId: live.row.productId, unitPrice: live.unit, quantity: line.quantity, lineTotal: live.lineTotal });
        subtotalCents += Math.round(live.lineTotal * 100);
        if (live.requiresRxReview) hasRxLine = true;
        continue;
      }

      // Till-wins: live resolution failed outright (missingReason set) or
      // succeeded but disagreed on price (priceDrifted). Either way `snap` is
      // guaranteed here — the catch above only sets missingReason when a
      // snapshot exists, and priceDrifted's own definition requires one.
      itemsToInsert.push(lineFromSnapshot(snap!));
      lineOfItem.push(i);
      bundleOfItem.push(null);
      promotionLines.push({ productId: snap!.productId, unitPrice: snap!.unitPrice, quantity: snap!.quantity, lineTotal: snap!.lineTotal });
      subtotalCents += Math.round(snap!.lineTotal * 100);
      anyDrift = true;
      if (missingReason) {
        missingEntities.push({ lineIndex: i, productId: line.productId, variantId: line.variantId, reason: missingReason });
      }
    }

    // 3. Fulfillment: delivery fee + area, or pickup.
    let deliveryFee = 0;
    let deliveryAreaId: string | null = null;
    let deliveryAreaName: string | null = null;
    let deliveryAddress: string | null = null;
    if (input.fulfillmentType === "delivery") {
      if (!input.areaId) throw new AreaNotDeliverableError();
      if (!input.addressText?.trim()) throw new OrderValidationError("missing delivery address");
      const [area] = await tx.select().from(deliveryAreas)
        .where(and(eq(deliveryAreas.id, input.areaId), eq(deliveryAreas.branchId, input.branchId), eq(deliveryAreas.isActive, true))).limit(1);
      if (!area) throw new AreaNotDeliverableError();
      if (!input.linkedTo && subtotalCents < Math.round(Number(area.minOrderAmount) * 100)) throw new MinimumOrderNotMetError(money(Number(area.minOrderAmount)));
      deliveryFee = input.linkedTo ? 0 : Number(area.deliveryFee);
      deliveryAreaId = area.id;
      deliveryAreaName = area.nameEn;
      deliveryAddress = input.addressText.trim();
    }

    if (input.linkedTo) {
      // Under a row lock: a cancel of the first order waits for this one to
      // commit (and then cancels it too — see cancelLinkedOrders), or wins and
      // this read sees it is no longer pending.
      const [first] = await tx.select().from(orders).where(eq(orders.id, input.linkedTo.orderId)).for("update").limit(1);
      if (!first || first.status !== "pending" || first.branchId !== input.branchId || first.fulfillmentType !== input.fulfillmentType
        || (first.scheduledFor?.getTime() ?? null) !== (scheduledFor?.getTime() ?? null)) {
        throw new OrderValidationError("the order this one is linked to is no longer open");
      }
    }

    // 3b. Trade-account discount (P4, decision T5) — a flat % off the
    // subtotal, folded into the SAME orderDiscountAmount slot rather than a
    // new pipeline. Capability-gated: a trade-approved customer on a
    // non-timber tenant gets nothing, and a guest (no customerId) never does.
    // Since #225 the percentage is taken off the POST-promotion subtotal
    // (spec §3 step 7) — identical to before for an order with no promotion.
    let tradeDiscountPercent: number | null = null;
    if (input.customerId && caps.tradeAccounts) {
      const [customer] = await tx.select({
        tradeApproved: customers.tradeApproved,
        tradeDiscountPercent: customers.tradeDiscountPercent,
      }).from(customers).where(eq(customers.id, input.customerId)).limit(1);
      if (customer?.tradeApproved && customer.tradeDiscountPercent) {
        tradeDiscountPercent = Number(customer.tradeDiscountPercent);
      }
    }

    // 3c. Promotions (#225, spec §2-§9) — the same evaluator the storefront,
    // the WhatsApp runner and the till run. A tenant with no promotions loads
    // no rules and every figure below is what it always was.
    const lineTotalsBefore = promotionLines.map((l) => l.lineTotal);
    const promotionCtx = {
      now, timeZone: tz, channel, branchId: input.branchId, deliveryFee,
      couponCode: input.couponCode ?? null,
    };
    let promotionEval: PromotionEvaluation;
    let tillClaims: AppliedPromotion[] | undefined;
    if (input.replay) {
      // The till says WHICH promotions applied (it may have been offline; the
      // customer has paid); the server decides HOW MUCH each took, from the
      // real rule and these lines (review #3). A claim for a promotion that
      // does not exist, or for a different amount, is recorded at the
      // server's figure and audited as drift — never at the till's.
      tillClaims = input.replay.appliedPromotions ?? [];
      const claimed = tillClaims.length > 0 ? await loadClaimedRulesTx(tx, tillClaims.map((c) => c.promotionId)) : [];
      const coupon = claimed.find((r) => r.code !== null);
      const asRung = claimed.filter((r) => r.code === null || r === coupon).map((r) => asRungAtTill(r, channel));
      promotionEval = evaluatePromotions(asRung, promotionLines, { ...promotionCtx, couponCode: coupon?.code ?? null });
    } else {
      const rules = await loadPromotionRulesTx(tx, { channel, branchId: input.branchId, couponCode: input.couponCode });
      promotionEval = evaluatePromotions(rules, promotionLines, promotionCtx);
      if (promotionEval.coupon?.status === "rejected") {
        const c = promotionEval.coupon;
        throw new CouponRejectedError(c.reason, c.minSubtotal !== undefined ? money(c.minSubtotal) : undefined);
      }
      if (input.expectedPromotionDiscount !== undefined
        && Math.abs(input.expectedPromotionDiscount - promotionEval.discountTotal) > 0.001) {
        throw new PromotionChangedError(input.expectedPromotionDiscount, promotionEval.discountTotal);
      }
      if (input.expectedPromotionIds !== undefined) {
        const shown = [...new Set(input.expectedPromotionIds)].sort().join(",");
        const applied = promotionEval.applied.map((p) => p.promotionId).sort().join(",");
        if (shown !== applied) throw new PromotionChangedError(-1, promotionEval.discountTotal);
      }
    }
    // Each line carries its promotion amounts (spec §5): discountAmount is the
    // manual line discount plus them, lineTotal is net of both — which is what
    // refunds, refund VAT and the ETA builder already read.
    promotionEval.lineDiscounts.forEach((off, i) => {
      if (off <= 0) return;
      const row = itemsToInsert[i];
      row.discountAmount = money((Math.round(Number(row.discountAmount) * 100) + Math.round(off * 100)) / 100);
      row.lineTotal = money((Math.round(Number(row.lineTotal) * 100) - Math.round(off * 100)) / 100);
    });

    // 4. Totals — single source of money math (src/lib/order-totals.ts). Each
    // line is already reduced by its own discount and its promotions; the
    // order-level slot (manual + trade) further reduces that, and
    // computeOrderTotals — called exactly once inside totalsAfterPromotions —
    // applies the service charge and VAT to the final base.
    const totals = totalsAfterPromotions(
      pricing, lineTotalsBefore, promotionEval, deliveryFee, input.orderDiscountAmount ?? 0, tradeDiscountPercent,
    );
    const orderDiscount = totals.orderDiscountAmount;

    // The register must never quietly charge a different amount than the one
    // shown to the customer. A stale cached catalog lands here.
    // Replay is the one exception: till-wins already resolved every line
    // (live or snapshot) above, and re-litigating the total here would be
    // exactly the 409-that-cannot-happen the design doc rules out — a device
    // reconnecting to flush an outage must never be refused.
    if (!input.replay && input.expectedTotal !== undefined && Math.abs(input.expectedTotal - totals.total) > 0.001) {
      throw new TotalMismatchError(input.expectedTotal, totals.total);
    }

    // 5. Order number (per-tenant max+1). Acquire the per-tenant advisory lock
    // only now — after all validation I/O — so concurrent checkouts serialize
    // for just the read-max-then-insert window, not the whole transaction. No
    // explicit tenant filter needed: FORCE RLS scopes this MAX to the tenant
    // via app.tenant_id (set by withTenant), same as every other query here.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${tenantId})::bigint)`);
    const [{ next }] = await tx.select({ next: sql<number>`COALESCE(MAX(${orders.orderNumber}), 0) + 1` }).from(orders);
    const orderNumber = Number(next);
    const statusToken = randomUUID();

    // 6. Insert order + items + initial status event
    // P3: an Rx cart needs an owner for the compliance trail (decision R3) and
    // a script on file before it can be placed at all.
    let pendingRxId: string | null = null;
    if (hasRxLine) {
      if (!input.customerId) {
        throw new PrescriptionRequiredError("sign_in");
      }

      // #187 review: an explicit prescriptionId (the upload this checkout just
      // performed) is authoritative — claim exactly it, no age window needed.
      if (input.prescriptionId) {
        const [explicit] = await tx.select({ id: prescriptions.id }).from(prescriptions)
          .where(and(
            eq(prescriptions.id, input.prescriptionId),
            eq(prescriptions.tenantId, tenantId),
            eq(prescriptions.customerId, input.customerId),
            eq(prescriptions.status, "pending"),
            isNull(prescriptions.orderId),
          ))
          .limit(1);
        if (!explicit) throw new PrescriptionRequiredError("reupload");
        pendingRxId = explicit.id;
      } else {
        const [pendingRx] = await tx.select({ id: prescriptions.id }).from(prescriptions)
          .where(and(
            eq(prescriptions.tenantId, tenantId),
            eq(prescriptions.customerId, input.customerId),
            eq(prescriptions.status, "pending"),
            isNull(prescriptions.orderId),
            // #185: only claim a FRESH upload. A script from a failed attempt
            // hours ago must not silently attach to today's unrelated basket.
            gte(prescriptions.createdAt, new Date(Date.now() - PRESCRIPTION_CLAIM_MAX_AGE_MS)),
          ))
          .orderBy(desc(prescriptions.createdAt))
          .limit(1);
        if (!pendingRx) throw new PrescriptionRequiredError("upload");
        pendingRxId = pendingRx.id;
      }
    }

    // The shopper's payment receipt, claimed by id inside this transaction
    // (row-locked, so two orders cannot share one). Offline methods only.
    const proof = paymentMethod !== "cash" ? await findClaimableProof(tx, input.paymentProofId, now) : null;

    const [order] = await tx.insert(orders).values({
      tenantId, branchId: input.branchId, orderNumber,
      fulfillmentType: input.fulfillmentType, status: "pending",
      rxReviewStatus: hasRxLine ? "pending" : "not_required",
      paymentMethod,
      paymentStatus,
      paymentReference,
      paymentProofPath: proof?.path ?? null,
      channel: input.channel ?? "web",
      cashierUserId: input.cashierUserId ?? null,
      customerId: input.customerId ?? null,
      customerName: input.customerName.trim(),
      // The canonical form the validator above checked (#187 review) — spacing,
      // bidi marks and Arabic-Indic digits are presentation, not the number.
      customerPhone: normalizePhone(input.customerPhone), customerEmail, notes: input.notes?.trim() || null,
      locale: input.locale === "ar" || input.locale === "en" ? input.locale : null,
      deliveryAreaId, deliveryAreaNameSnapshot: deliveryAreaName, deliveryAddressText: deliveryAddress,
      subtotal: money(totals.subtotal),
      vatRateSnapshot: money(totals.vatRate),
      vatAmount: money(totals.vatAmount),
      serviceChargeAmount: totals.serviceChargeAmount > 0 ? money(totals.serviceChargeAmount) : null,
      // The fee CHARGED: a free-delivery promotion's waiver is recorded on
      // order_promotions.delivery_discount (spec §6).
      deliveryFee: money(totals.deliveryFee),
      discountAmount: money(orderDiscount),
      discountReason: input.orderDiscountReason ?? null,
      total: money(totals.total),
      statusToken,
      scheduledFor,
      // Replay: the till's own clock, not whenever the reconnect happened to
      // flush this event — see the `replay` field's doc comment.
      ...(input.replay ? { placedAt: input.replay.occurredAt } : {}),
    }).returning();

    // Bind the receipt to this order, and record that in the audit trail. This
    // is the ONLY audit row a receipt produces — the anonymous upload itself
    // writes none (see payments/offline/proof-upload.ts).
    if (proof) {
      await markProofAttached(tx, proof.id, order.id, now);
      await recordAuditEvent(
        { tenantId, branchId: input.branchId, actorUserId: null, fingerprint: input.audit?.fingerprint ?? emptyFingerprint() },
        {
          action: "payment.proof_attached", entityType: "order", entityId: order.id,
          summary: `Payment receipt attached to order #${orderNumber}`,
          metadata: { proofId: proof.id, contentType: proof.contentType, sizeBytes: proof.sizeBytes },
          actorType: "customer",
        },
        tx,
      );
    }

    // Bind the script to the order it cleared for — the review decision then
    // moves this exact order's gate, never a later unrelated one.
    if (pendingRxId) {
      await tx.update(prescriptions).set({ orderId: order.id }).where(eq(prescriptions.id, pendingRxId));
    }

    // Inserted one line at a time so each id is unambiguously paired with the
    // line it came from. Postgres does not promise a multi-row INSERT ...
    // RETURNING yields rows in VALUES order, and pairing by index on that
    // assumption would make every sale_deduction cite the wrong order item — a
    // cancel, or a per-line refund, would then restock the wrong product.
    const inserted: { id: string }[] = [];
    for (const i of itemsToInsert) {
      const [row] = await tx.insert(orderItems)
        .values({ ...i, tenantId, orderId: order.id })
        .returning({ id: orderItems.id });
      inserted.push(row);
    }
    await tx.insert(orderStatusEvents).values({ tenantId, orderId: order.id, fromStatus: null, toStatus: "pending" });
    // Which bundle each component line was sold in (conversion spec §3).
    const bundleRows = bundleOfItem.flatMap((b, k) => (b === null ? [] : [{
      tenantId, orderId: order.id, orderItemId: inserted[k].id,
      bundleProductId: b.bundleProductId, bundleLine: b.bundleLine, bundleQuantity: b.bundleQuantity,
      nameEn: b.nameEn, nameAr: b.nameAr, bundleDiscount: money(b.bundleDiscount),
    }]));
    if (bundleRows.length > 0) await tx.insert(orderItemBundles).values(bundleRows);
    // Cross-sell uptake (conversion spec §4, §7): one row per suggested line.
    const crossSold = input.lines.filter((l) => l.origin === "cross_sell")
      .map((l) => ({ tenantId, kind: "cross_sell_added" as const, orderId: order.id, productId: l.productId }));
    if (crossSold.length > 0) await tx.insert(conversionEvents).values(crossSold);

    // Promotion uses (spec §7-§8): claimed here — after the per-tenant
    // advisory lock above, so two shoppers racing for a code's last use are
    // serialised and exactly one wins — and recorded per order and per line.
    if (promotionEval.applied.length > 0 || (tillClaims && tillClaims.length > 0)) {
      await recordPromotionUses(tx, {
        tenantId, branchId: input.branchId, orderId: order.id, orderNumber,
        orderItemIds: inserted.map((r) => r.id),
        applied: promotionEval.applied,
        customerId: input.customerId ?? null,
        customerPhone: channel === "pos" ? null : normalizePhone(input.customerPhone),
        replay: Boolean(input.replay),
        claim: input.replay?.couponClaim,
        tillClaims,
        audit: {
          fingerprint: input.audit?.fingerprint ?? emptyFingerprint(),
          actorUserId: input.audit?.actorUserId ?? input.cashierUserId ?? null,
          actorType: input.audit?.actorType ?? (input.cashierUserId ? "user" : "customer"),
        },
      });
    }

    // Inventory deduction — atomic with the order because it runs on THIS tx. A
    // retail shortfall throws OutOfStockError and rolls the whole order back, so
    // no order exists, exactly as the flat-integer guard behaved. A sellable with
    // no product_inventory_links row deducts nothing, which is what lets an
    // untracked product (and a restaurant that has not built recipes yet) sell
    // freely. Deduction is deliberately after the items insert so every
    // sale_deduction row can cite the order-item it came from.
    if (caps.inventory) {
      for (let i = 0; i < itemsToInsert.length; i++) {
        const line = itemsToInsert[i];
        await deductForOrderLine(tx, {
          tenantId, branchId: input.branchId,
          productId: line.productId, variantId: line.variantId,
          quantity: line.quantity, orderItemId: inserted[i].id,
          allowNegative, byUserId: input.cashierUserId ?? null,
          productNameEn: line.nameEn, productNameAr: line.nameAr,
          // Cut-to-size: the length actually cut drives what stock is consumed,
          // so a 2.4m cut takes a board and returns the offcut rather than
          // silently retiring a whole one.
          cutLengthMm: line.dimensions?.lengthMm ?? null,
        });
      }
    }

    await recordAuditEvent(
      {
        tenantId, branchId: input.branchId,
        actorUserId: input.audit?.actorUserId ?? input.cashierUserId ?? null,
        fingerprint: input.audit?.fingerprint ?? emptyFingerprint(),
      },
      {
        action: "order.placed", entityType: "order", entityId: order.id,
        summary: `Order #${orderNumber} placed (${input.channel ?? "web"})`,
        metadata: { orderNumber, channel: input.channel ?? "web", total: money(totals.total) },
        actorType: input.audit?.actorType ?? (input.cashierUserId ? "user" : "customer"),
      },
      tx,
    );

    // Till-wins, flagged: the device is never refused for this, but the
    // cloud's system-of-record still needs to know it happened. One event
    // per order covers every line that drifted — a per-line event would just
    // make the same fact harder to review.
    //
    // `anyDrift` only sees LINE-level disagreement. Tax and fee drift moves
    // the total with every line agreeing: VAT, service charge and
    // pricesIncludeVat come from getCheckoutPricing, read live at replay
    // time, and no line snapshot can carry them. Without the totals check
    // below, a mid-outage VAT change is an under- or over-charged order with
    // nothing at all in the audit chain.
    const totalDrifted = Boolean(input.replay) && input.expectedTotal !== undefined
      && Math.abs(input.expectedTotal - totals.total) > 0.001;
    if (anyDrift || totalDrifted) {
      const expectedTotal = input.expectedTotal ?? totals.total;
      await recordAuditEvent(
        {
          tenantId, branchId: input.branchId,
          actorUserId: input.audit?.actorUserId ?? input.cashierUserId ?? null,
          fingerprint: input.audit?.fingerprint ?? emptyFingerprint(),
        },
        {
          action: "pos.replay.price_drift", entityType: "order", entityId: order.id,
          summary: `Order #${orderNumber} replayed with till-wins pricing (${missingEntities.length} missing entit${missingEntities.length === 1 ? "y" : "ies"})`,
          metadata: {
            expectedTotal: money(expectedTotal),
            serverTotal: money(totals.total),
            catalogVersion: input.replay?.catalogVersion ?? null,
            missingEntities,
            ...(driftedLines.length > 0 ? { driftedLines } : {}),
          },
          actorType: input.audit?.actorType ?? (input.cashierUserId ? "user" : "customer"),
        },
        tx,
      );
    }

    const itemIdsByLine = input.lines.map((_, li) => inserted.filter((_, k) => lineOfItem[k] === li).map((r) => r.id));
    const placed: PlaceOrderResult = {
      orderId: order.id, orderNumber, statusToken, total: totals.total,
      itemIds: itemIdsByLine.map((ids) => ids[0]), itemIdsByLine,
    };
    // Last statement before the transaction returns: a throw here rolls back
    // the order, its items, the stock deduction, and order.placed together.
    await input.onPlaced?.(tx, placed);
    return placed;
  });

  // Meter usage (control table, outside the tenant tx). By design (spec §2)
  // there is NO hard cap in v1 — orders/month is recorded for visibility only,
  // so checkUsage is intentionally not enforced at placement.
  await incrementUsage(tenantId, "orders");
  // Outside the transaction, after it commits: a broadcast for an order that
  // then rolled back would send every subscriber to refetch a row that never
  // existed. A replayed sale is silent here — its batch publishes once, in
  // ingestEvents, instead of once per event on the flush path.
  if (!input.replay) {
    await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: [result.orderId] });
  }
  return result;
}

export async function getOrderByToken(tenantId: string, token: string): Promise<OrderWithItems | null> {
  return withTenant(tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.statusToken, token)).limit(1);
    if (!order) return null;
    const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, order.id));
    return { ...order, items };
  });
}

/**
 * Returns a cancelled order's stock by REVERSING the ledger, not by adding an
 * integer back: each `sale_deduction` gets a matching `refund_restock` row
 * against the same lot, so FIFO cost layers stay honest instead of a returned
 * item re-entering stock at the wrong cost. Appending rather than editing is
 * also the only option — the ledger is append-only.
 *
 * Idempotent: reverseOrderDeductions skips a deduction that already has a
 * reversal, so a re-entrant cancel cannot double-restock.
 */
async function restockOrderItems(
  tx: Parameters<Parameters<typeof withTenant>[1]>[0],
  tenantId: string, orderId: string, caps: { inventory: boolean },
): Promise<void> {
  if (!caps.inventory) return;
  await reverseOrderDeductions(tx, { tenantId, orderId });
}

/**
 * Whether this tenant's vertical tracks stock at all — the one input
 * `restockRefundedLines` needs and the one it must NOT read for itself.
 *
 * IT EXISTS TO BE CALLED BEFORE A TRANSACTION OPENS. `getTenantById` goes
 * through the global `db`, i.e. a pool connection of its own, so resolving this
 * inside a `withTenant` block makes one request hold two connections at once —
 * the deadlock shape documented at `issueRefund`'s hoists. Extracting it as a
 * named function rather than leaving the caller to spell `getTenantById` +
 * `getCapabilities` itself keeps the derivation in ONE place: a second caller
 * deriving "does this vertical restock?" differently is how the restock path and
 * the capability that gates it drift apart.
 */
export async function resolveRestockCapabilities(tenantId: string): Promise<{ stockTracking: boolean }> {
  const tenant = await getTenantById(tenantId);
  return getCapabilities((tenant?.vertical ?? "restaurant") as VerticalId);
}

/**
 * Returns specific order-item quantities to stock for a refund. Line- and
 * quantity-scoped (unlike restockOrderItems, which restocks a whole order).
 * FORWARD DEP (Spec 8): when the stock_ledger exists, replace the integer
 * add-back with a `refund_restock` ledger row reversing the original
 * sale_deduction on the same lot (per the inventory spec's restock-on-refund
 * path). Until then this is the integer fallback; a no-op for verticals with
 * stockTracking off (e.g. restaurant).
 *
 * `caps` IS A PARAMETER BECAUSE THIS RUNS INSIDE SOMEONE ELSE'S TRANSACTION.
 * It used to call `getTenantById` itself, which reads through the global `db` —
 * a SECOND pool connection taken while the caller's `withTenant` still holds its
 * own. That is the exact pool-deadlock class round 1 fixed for `isFiscalEnabled`
 * (see `issueRefund`), and it was reachable here through a narrower gate: only a
 * refund carrying at least one restockable line got that far, which is why it
 * survived the first sweep. The caller resolves it with
 * `resolveRestockCapabilities` BEFORE opening the transaction. DO NOT read the
 * tenant in here again — the parameter is the fix, not a convenience, and
 * `restockOrderItems` above takes its `caps` the same way for the same reason.
 */
// `tenantId` is GONE from the signature rather than left unused: it was only
// ever there to feed the `getTenantById` call this change removed. Row scoping
// never depended on it — every statement below runs on the caller's `tx`, so
// RLS scopes them, which is the same reason a stray tenant predicate here would
// be restating a database guarantee.
export async function restockRefundedLines(
  tx: Parameters<Parameters<typeof withTenant>[1]>[0],
  lines: { orderItemId: string; quantity: number; restock: boolean }[],
  caps: { stockTracking: boolean },
): Promise<void> {
  const toRestock = lines.filter((l) => l.restock && l.quantity > 0);
  if (toRestock.length === 0) return;
  if (!caps.stockTracking) return;
  for (const l of toRestock) {
    const [item] = await tx.select().from(orderItems).where(eq(orderItems.id, l.orderItemId)).limit(1);
    if (!item) continue;
    if (item.variantId) {
      await tx.update(productVariants)
        .set({ stockQuantity: sql`${productVariants.stockQuantity} + ${l.quantity}` })
        .where(eq(productVariants.id, item.variantId));
    } else {
      await tx.update(products)
        .set({ stockQuantity: sql`${products.stockQuantity} + ${l.quantity}` })
        .where(and(eq(products.id, item.productId), eq(products.trackStock, true)));
    }
  }
}

/** Customer-initiated cancel, authorised by possession of the status token.
 * Policy: only while still `pending` — once the restaurant confirms, the
 * customer escalates via phone/WhatsApp instead. Dashboard cancels keep their
 * wider state-machine rights via transitionStatus. */
/**
 * Why the branch would refuse an order for `scheduledFor` (null = as soon as
 * possible) placed at `now` — the same rules `placeOrder` applies — or null
 * when it would take it. Lets a caller decline to OFFER what placement would
 * refuse (the post-purchase offer, conversion spec §4).
 */
export async function scheduleRefusal(
  tenantId: string, branchId: string, scheduledFor: Date | null, now: Date,
): Promise<InvalidScheduleError["detail"] | "not_accepting" | null> {
  const tenant = await getTenantById(tenantId);
  if (!tenant) return "not_accepting";
  const tz = tenant.timezone;
  if (scheduledFor) {
    if (scheduledFor.getTime() < now.getTime() + MIN_LEAD_MINUTES * 60_000) return "too_soon";
    if (!isWithinSchedulingHorizon(tz, now, scheduledFor)) return "too_far";
  }
  const [branch] = await withTenant(tenantId, (tx) => tx.select().from(branches).where(eq(branches.id, branchId)).limit(1));
  if (!branch) return "not_accepting";
  if (scheduledFor) return isBranchOrderableAt(branch, tz, scheduledFor) ? null : "closed_at_time";
  return isBranchOrderableAt(branch, tz, now) ? null : "not_accepting";
}

/**
 * The orders placed from this one (a post-purchase order rides its delivery,
 * conversion spec §4) travel with it: when it is cancelled or rejected, each
 * of them still open is cancelled too, in the same transaction, the way a
 * dashboard cancel is — stock back, promotion uses released, status event,
 * audit. A paid one is cancelled exactly as any paid order is on this base
 * (its payment record stays for the refund). Returns the ids it cancelled.
 */
async function cancelLinkedOrders(
  tx: Parameters<Parameters<typeof withTenant>[1]>[0],
  tenantId: string, firstOrderId: string, caps: { inventory: boolean },
  actor: { userId: string | null; fingerprint: AuditFingerprint; actorType: AuditActorType },
): Promise<string[]> {
  const links = await tx.select({ linkedOrderId: orderLinks.linkedOrderId }).from(orderLinks).where(eq(orderLinks.orderId, firstOrderId));
  const cancelled: string[] = [];
  for (const { linkedOrderId } of links) {
    const [linked] = await tx.select().from(orders).where(eq(orders.id, linkedOrderId)).for("update").limit(1);
    if (!linked || !canTransition(linked.status, "cancelled", linked.fulfillmentType)) continue;
    const reason = "linked_order_cancelled";
    const [updated] = await tx.update(orders)
      .set({ status: "cancelled", cancelReason: reason, updatedAt: new Date() })
      .where(and(eq(orders.id, linked.id), eq(orders.status, linked.status)))
      .returning();
    if (!updated) continue;
    await restockOrderItems(tx, tenantId, linked.id, caps);
    await releasePromotionUses(tx, {
      tenantId, branchId: updated.branchId, orderId: linked.id,
      audit: { fingerprint: actor.fingerprint, actorUserId: actor.userId, actorType: actor.actorType },
    });
    await enqueueStatusUpdate(tx, updated, "cancelled");
    await tx.insert(orderStatusEvents).values({
      tenantId, orderId: linked.id, fromStatus: linked.status, toStatus: "cancelled", changedByUserId: actor.userId, reason,
    });
    await recordAuditEvent(
      { tenantId, branchId: updated.branchId, actorUserId: actor.userId, fingerprint: actor.fingerprint },
      { action: "order.status_changed", entityType: "order", entityId: linked.id,
        summary: `Order status ${linked.status} → cancelled (the order it travels with was cancelled)`,
        metadata: { before: linked.status, after: "cancelled", reason, firstOrderId, paymentStatus: updated.paymentStatus },
        actorType: actor.actorType },
      tx,
    );
    cancelled.push(linked.id);
  }
  return cancelled;
}

export async function cancelOrderByToken(tenantId: string, token: string, audit?: { fingerprint: AuditFingerprint }): Promise<Order> {
  const tenant = await getTenantById(tenantId);
  const caps = getCapabilities((tenant?.vertical ?? "restaurant") as VerticalId);
  const cancelled = await withTenant(tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.statusToken, token)).limit(1);
    if (!order) throw new OrderNotFoundError();
    if (order.status !== "pending" || !canTransition(order.status, "cancelled", order.fulfillmentType)) {
      throw new InvalidTransitionError(order.status, "cancelled");
    }
    // The status guard in the WHERE makes the UPDATE itself the serialization
    // point: under READ COMMITTED it re-evaluates against the latest committed
    // row version after any blocking writer commits, so exactly one concurrent
    // writer wins and the loser sees no row.
    const [updated] = await tx.update(orders)
      .set({ status: "cancelled", cancelReason: "cancelled_by_customer", updatedAt: new Date() })
      .where(and(eq(orders.id, order.id), eq(orders.status, "pending")))
      .returning();
    if (!updated) throw new InvalidTransitionError(order.status, "cancelled");
    await restockOrderItems(tx, tenantId, order.id, caps);
    await releasePromotionUses(tx, {
      tenantId, branchId: updated.branchId, orderId: order.id,
      audit: { fingerprint: audit?.fingerprint ?? emptyFingerprint(), actorUserId: null, actorType: "customer" },
    });
    await tx.insert(orderStatusEvents).values({
      tenantId, orderId: order.id, fromStatus: order.status, toStatus: "cancelled",
      changedByUserId: null, reason: "cancelled_by_customer",
    });
    await recordAuditEvent(
      { tenantId, branchId: updated.branchId, actorUserId: null, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      { action: "order.cancelled", entityType: "order", entityId: order.id,
        summary: `Order cancelled by customer`, metadata: { reason: "cancelled_by_customer" }, actorType: "customer" },
      tx,
    );
    const alsoCancelled = await cancelLinkedOrders(tx, tenantId, order.id, caps, {
      userId: null, fingerprint: audit?.fingerprint ?? emptyFingerprint(), actorType: "customer",
    });
    return { updated, alsoCancelled };
  });
  // Post-commit (see placeOrder). A customer walking away must reach the
  // kitchen as fast as any other status change — the relaxed poll is not
  // where staff should learn about it.
  await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: [cancelled.updated.id, ...cancelled.alsoCancelled] });
  return cancelled.updated;
}

export async function getOrder(tenantId: string, orderId: string): Promise<OrderDetail> {
  return withTenant(tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw new OrderNotFoundError();
    const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
    const events = await tx.select().from(orderStatusEvents).where(eq(orderStatusEvents.orderId, orderId)).orderBy(orderStatusEvents.createdAt);
    return { ...order, items, events };
  });
}

export type ListOrdersOpts = { branchId?: string; status?: OrderStatus; limit?: number };

export async function listOrders(tenantId: string, opts: ListOrdersOpts): Promise<Order[]> {
  return withTenant(tenantId, (tx) => {
    const conds = [];
    if (opts.branchId) conds.push(eq(orders.branchId, opts.branchId));
    if (opts.status) conds.push(eq(orders.status, opts.status));
    const base = tx.select().from(orders);
    const q = conds.length > 0 ? base.where(and(...conds)) : base;
    return q.orderBy(desc(orders.placedAt)).limit(opts.limit ?? 100);
  });
}

/** Orders sitting in the merchant's manual-payment review queue (offline transfer proof pending), newest first. */
export async function listAwaitingPaymentOrders(tenantId: string): Promise<Order[]> {
  return withTenant(tenantId, (tx) =>
    tx.select().from(orders).where(eq(orders.paymentStatus, "pending_verification")).orderBy(desc(orders.placedAt)),
  );
}

/** The compact order shape the dashboard list (SSR + polling endpoint) renders. */
export type OrderRow = Pick<Order, "id" | "orderNumber" | "customerName" | "fulfillmentType" | "total" | "status" | "paymentStatus"> & {
  scheduledFor: string | null;
};

export function toOrderRow(o: Order): OrderRow {
  const { id, orderNumber, customerName, fulfillmentType, total, status, paymentStatus } = o;
  return {
    id, orderNumber, customerName, fulfillmentType, total, status, paymentStatus,
    scheduledFor: o.scheduledFor ? o.scheduledFor.toISOString() : null,
  };
}

export async function pendingOrderCount(tenantId: string): Promise<number> {
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select({ c: sql<number>`COUNT(*)` }).from(orders).where(eq(orders.status, "pending")),
  );
  return Number(row.c);
}

export async function ordersThisMonthCount(tenantId: string): Promise<number> {
  const now = new Date();
  const periodStart = new Date(now.getFullYear(), now.getMonth(), 1);
  const [row] = await withTenant(tenantId, (tx) =>
    tx.select({ c: sql<number>`COUNT(*)` }).from(orders).where(gte(orders.placedAt, periodStart)),
  );
  return Number(row.c);
}

export async function transitionStatus(tenantId: string, orderId: string, to: OrderStatus, userId: string, reason?: string, audit?: { fingerprint: AuditFingerprint }): Promise<Order> {
  const tenant = await getTenantById(tenantId);
  const caps = getCapabilities((tenant?.vertical ?? "restaurant") as VerticalId);
  let alsoCancelled: string[] = [];
  const updated = await withTenant(tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw new OrderNotFoundError();
    if (!canTransition(order.status, to, order.fulfillmentType)) throw new InvalidTransitionError(order.status, to);
    // P3: a script still awaiting (or refused by) a pharmacist blocks release
    // into fulfilment. Cancelling/rejecting stays available — a blocked order
    // must never be stuck.
    if (order.rxReviewStatus === "pending" && to !== "cancelled" && to !== "rejected") {
      throw new InvalidTransitionError(order.status, to);
    }
    // #165: an offline payment still awaiting verification must not hand over
    // goods. The order may enter the kitchen (preparing), but every target
    // that hands goods to a customer is refused until the payment is resolved
    // in the payments queue. Cancelling/rejecting stays exempt so a blocked
    // order is never stuck; COD (`unpaid`) is unaffected — unpaid by design,
    // not unverified.
    const RELEASE_TARGETS: readonly OrderStatus[] = ["ready", "out_for_delivery", "completed"];
    if (order.paymentStatus === "pending_verification" && RELEASE_TARGETS.includes(to)) {
      throw new PaymentNotVerifiedError(to);
    }
    const setCancel = (to === "cancelled" || to === "rejected") && reason ? { cancelReason: reason } : {};
    // Guarded UPDATE serializes against concurrent writers (see cancelOrderByToken).
    const [updated] = await tx.update(orders)
      .set({ status: to, updatedAt: new Date(), ...setCancel })
      .where(and(eq(orders.id, orderId), eq(orders.status, order.status)))
      .returning();
    if (!updated) throw new InvalidTransitionError(order.status, to);
    if (to === "cancelled" || to === "rejected") {
      await restockOrderItems(tx, tenantId, orderId, caps);
      // Every cancel/reject is before fulfilment (completed is terminal), so
      // the uses the order took go back (review #5).
      await releasePromotionUses(tx, {
        tenantId, branchId: updated.branchId, orderId,
        audit: { fingerprint: audit?.fingerprint ?? emptyFingerprint(), actorUserId: userId, actorType: "user" },
      });
      alsoCancelled = await cancelLinkedOrders(tx, tenantId, orderId, caps, {
        userId, fingerprint: audit?.fingerprint ?? emptyFingerprint(), actorType: "user",
      });
    }
    // WhatsApp orders announce confirmed/ready/out_for_delivery back into the
    // chat — enqueued here so the row commits with the transition, sent later
    // by the scheduled worker (Phase 3, D7).
    await enqueueStatusUpdate(tx, updated, to);
    await tx.insert(orderStatusEvents).values({ tenantId, orderId, fromStatus: order.status, toStatus: to, changedByUserId: userId, reason: reason ?? null });
    await recordAuditEvent(
      { tenantId, branchId: updated.branchId, actorUserId: userId, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      { action: "order.status_changed", entityType: "order", entityId: orderId,
        summary: `Order status ${order.status} → ${to}`,
        metadata: { before: order.status, after: to, reason: reason ?? null }, actorType: "user" },
      tx,
    );
    return updated;
  });
  // Post-commit (see placeOrder): the queue screens the customer and the till
  // are watching refetch on this, so a status the dashboard just set is on the
  // storefront within a second instead of on the next poll.
  await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: [orderId, ...alsoCancelled] });
  return updated;
}

export async function markPaid(tenantId: string, orderId: string, userId: string, audit?: { fingerprint: AuditFingerprint }): Promise<Order> {
  const paid = await withTenant(tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw new OrderNotFoundError();
    // A rejected/cancelled order can't be paid — guard the terminal-failure states.
    if (order.status === "cancelled" || order.status === "rejected") {
      throw new InvalidTransitionError(order.status, "paid");
    }
    // An offline payment awaiting verification must be resolved via
    // confirmOrderPayment/the payments queue (owner/manager-gated), not this
    // cash mark-paid path (staff-gated on orders:manage) — otherwise staff
    // could side-step the payments:confirm authorization boundary.
    if (order.paymentStatus === "pending_verification") {
      throw new InvalidTransitionError(order.paymentStatus, "paid");
    }
    const [updated] = await tx.update(orders)
      .set({ paymentStatus: "paid", updatedAt: new Date() })
      .where(eq(orders.id, orderId)).returning();
    await recordAuditEvent(
      { tenantId, branchId: updated.branchId, actorUserId: userId, fingerprint: audit?.fingerprint ?? emptyFingerprint() },
      { action: "order.marked_paid", entityType: "order", entityId: orderId,
        summary: `Order marked paid`, metadata: { total: updated.total }, actorType: "user" },
      tx,
    );
    return updated;
  });
  // Post-commit (see placeOrder).
  await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: [orderId] });
  return paid;
}

/** Merchant confirms an offline payment: pending_verification → paid. Guarded + idempotent.
 * No orderStatusEvents row: that table's toStatus tracks order.status (the fulfillment
 * state machine), not paymentStatus, and there's no unchanged-status audit row to write —
 * the guarded UPDATE (WHERE paymentStatus = 'pending_verification') is itself the audit
 * trail / idempotency source of truth.
 *
 * The guard also excludes terminal order states (cancelled/rejected) so a confirm can
 * never land on an order that's already been rejected: rejectOrderPayment claims
 * paymentStatus → 'unpaid' before it cancels, so the paymentStatus half of the guard
 * already blocks confirm-after-reject; the status exclusion here is defense in depth
 * against any other path that could cancel/reject an order without first resolving
 * its pending_verification payment. */
/**
 * `userId` is the human who accepted the money, or null when a provider
 * callback resolved it — a webhook has no person behind it, and recording a
 * synthetic id as though it were one would put a lie in the audit chain.
 */
export async function confirmOrderPayment(
  tenantId: string,
  orderId: string,
  userId: string | null,
  audit?: { fingerprint: AuditFingerprint },
): Promise<Order> {
  const confirmed = await withTenant(tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw new OrderNotFoundError();
    if (order.paymentStatus !== "pending_verification") throw new PaymentAlreadyResolvedError();
    // Mirrors markPaid's terminal-state guard: a cancelled/rejected order can't be paid.
    if (order.status === "cancelled" || order.status === "rejected") throw new PaymentAlreadyResolvedError();
    // Guarded UPDATE serializes against concurrent writers (see cancelOrderByToken).
    const [updated] = await tx.update(orders)
      .set({ paymentStatus: "paid", updatedAt: new Date() })
      .where(and(
        eq(orders.id, orderId),
        eq(orders.paymentStatus, "pending_verification"),
        notInArray(orders.status, ["cancelled", "rejected"]),
      ))
      .returning();
    if (!updated) throw new PaymentAlreadyResolvedError();

    // Accepting money is a financial state change with a named actor, so it
    // belongs in the chain (D1). The rejection path is audited too, via the
    // cancellation it delegates to.
    await recordAuditEvent(
      {
        tenantId,
        branchId: updated.branchId,
        actorUserId: userId,
        fingerprint: audit?.fingerprint ?? emptyFingerprint(),
      },
      {
        action: "payment.confirmed",
        entityType: "order",
        entityId: orderId,
        summary: `Offline payment confirmed for order #${updated.orderNumber}`,
        metadata: {
          paymentMethod: updated.paymentMethod,
          paymentReference: updated.paymentReference ?? null,
          total: updated.total,
        },
        actorType: userId ? "user" : "system",
      },
      tx,
    );
    return updated;
  });
  // Post-commit (see placeOrder). The payments queue is a shared work list —
  // a colleague's confirmation should drop the row off everyone's screen.
  await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: [orderId] });
  return confirmed;
}

/** Merchant rejects an offline payment: cancel the order + restock.
 * Before touching anything, we verify the downstream cancel would actually succeed
 * (canTransition(order.status, "cancelled", ...)) — if the order is already in a
 * terminal/non-cancellable status this throws InvalidTransitionError immediately,
 * with zero mutation. Without this pre-check, a half-applied write was possible:
 * the claim below would flip paymentStatus to 'unpaid' (dropping the order out of
 * the awaiting-payment queue) and only then would transitionStatus discover the
 * cancel is invalid and throw — leaving the order stuck as unpaid with no cancel
 * and no restock. This pre-check makes reject all-or-nothing for that case.
 *
 * Once the pre-check passes, we atomically CLAIM the payment (guarded UPDATE
 * paymentStatus 'pending_verification' → 'unpaid') in its own withTenant
 * transaction — this is the serialization point: it moves paymentStatus off
 * pending_verification so a racing confirmOrderPayment can no longer win (its
 * guard requires paymentStatus = 'pending_verification'). Only once the claim
 * succeeds do we cancel + restock, reusing the dashboard cancel path (guarded
 * UPDATE + restock + status-event audit row) already in transitionStatus, so
 * cancelling for a bad/missing payment looks identical to any other dashboard
 * cancel in the order's history. */
export async function rejectOrderPayment(tenantId: string, orderId: string, userId: string, reason?: string): Promise<Order> {
  await withTenant(tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw new OrderNotFoundError();
    if (!canTransition(order.status, "cancelled", order.fulfillmentType)) {
      throw new InvalidTransitionError(order.status, "cancelled");
    }
    const [claimed] = await tx.update(orders)
      .set({ paymentStatus: "unpaid", updatedAt: new Date() })
      .where(and(eq(orders.id, orderId), eq(orders.paymentStatus, "pending_verification")))
      .returning();
    if (!claimed) throw new PaymentAlreadyResolvedError();
  });
  return transitionStatus(tenantId, orderId, "cancelled", userId, reason ?? "offline_payment_rejected");
}
