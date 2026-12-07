import { and, eq, inArray } from "drizzle-orm";
import type { Tx } from "@/db/with-tenant";
import { computeLineTotal } from "@/lib/order-totals";
import { computeDimensionalUnitPrice } from "@/server/catalog/dimensional-pricing";
import { isDimensionalUom } from "@/server/catalog/uom";
import { products, modifierGroups, modifierOptions, branchProductAvailability, productVariants } from "@/server/catalog/schema";
import { InvalidVariantError } from "@/server/catalog/errors";
import type { SelectedModifier } from "./schema";
import type { PlaceOrderLine } from "./service";
import { OrderValidationError, OutOfStockError } from "./errors";
import { money } from "./money";

/**
 * The ONE place a requested line is resolved against the live catalog.
 *
 * Extracted verbatim from `placeOrder` (G7) so that a line ADDED BY AN ORDER
 * EDIT is validated and priced by exactly the rules a line placed at checkout
 * is: published, available at the branch, the branch price override, variant
 * rules, modifier min/max, dimensional pricing. Two resolvers would be two
 * prices for the same product.
 */

/** What an `order_items` row is built from (everything but ids). */
export type OrderItemRow = {
  productId: string; variantId: string | null; variantNameEn: string | null; variantNameAr: string | null;
  nameEn: string; nameAr: string; unitBasePrice: string; quantity: number; lineTotal: string;
  discountAmount: string; selectedModifiers: SelectedModifier[]; dimensions: PlaceOrderLine["dimensions"] | null;
};

export type ResolveLineContext = {
  branchId: string;
  /** Refuse a tracked line at zero stock before any write (the caller's channel policy). */
  refuseOutOfStock: boolean;
  /** Whether this tenant's vertical reviews prescriptions (`caps.pharmacistReview`). */
  pharmacistReview: boolean;
};

export type ResolvedLine = { row: OrderItemRow; unit: number; lineTotal: number; requiresRxReview: boolean };

/**
 * #167 early out-of-stock refusal, by channel — ONE rule for checkout and for
 * an edit of an order on that channel (#227 review). allowNegativeStock exists
 * so a KITCHEN is never blocked at the till, not so a customer can order what
 * the storefront itself shows as sold out:
 *   • web / WhatsApp — always refuse a tracked line at zero stock;
 *   • live POS       — honour the tenant's allowNegative policy;
 *   • POS replay     — never refuse: the sale physically happened.
 * The inventory FIFO deduction still applies `allowNegative` on every channel
 * as the transactional backstop.
 */
export function refusesOutOfStock(channel: "web" | "pos" | "whatsapp", opts: { allowNegative: boolean; replay?: boolean }): boolean {
  if (opts.replay) return false;
  return channel === "pos" ? !opts.allowNegative : true;
}

/** The early stock check alone, for a kept line whose quantity an edit raises. */
export async function assertLineInStock(tx: Tx, line: { productId: string; variantId: string | null }): Promise<void> {
  if (line.variantId) {
    const [variant] = await tx.select().from(productVariants).where(eq(productVariants.id, line.variantId)).limit(1);
    if (variant && variant.stockQuantity !== null && variant.stockQuantity <= 0) throw new OutOfStockError(variant.nameEn, variant.nameAr);
    return;
  }
  const [product] = await tx.select().from(products).where(eq(products.id, line.productId)).limit(1);
  if (product?.trackStock && (product.stockQuantity ?? 0) <= 0) throw new OutOfStockError(product.nameEn, product.nameAr);
}

/** Throws OrderValidationError / InvalidVariantError / OutOfStockError for
 *  anything the catalog can't stand behind right now. */
export async function resolveCatalogLine(tx: Tx, ctx: ResolveLineContext, line: PlaceOrderLine): Promise<ResolvedLine> {
  const [product] = await tx.select().from(products).where(and(eq(products.id, line.productId), eq(products.isPublished, true))).limit(1);
  if (!product) throw new OrderValidationError("product unavailable");
  // #167 early refusal (policy: `ctx.refuseOutOfStock`, above). Variant lines
  // are judged by the variant's own stock check below.
  if (ctx.refuseOutOfStock && !line.variantId && product.trackStock && (product.stockQuantity ?? 0) <= 0) {
    throw new OutOfStockError(product.nameEn, product.nameAr);
  }

  const [avail] = await tx.select().from(branchProductAvailability)
    .where(and(eq(branchProductAvailability.branchId, ctx.branchId), eq(branchProductAvailability.productId, product.id))).limit(1);
  if (avail && !avail.isAvailable) throw new OrderValidationError("product unavailable at branch");
  const effectiveBase = avail?.priceOverride ?? product.basePrice;

  const requiresRxReview = Boolean(product.requiresPrescription && ctx.pharmacistReview);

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
    if (ctx.refuseOutOfStock && variant.stockQuantity !== null && variant.stockQuantity <= 0) {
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
}
