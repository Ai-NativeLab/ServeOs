import { and, eq, inArray } from "drizzle-orm";
import type { Tx } from "@/db/with-tenant";
import { products, productVariants, modifierGroups, modifierOptions, branchProductAvailability } from "@/server/catalog/schema";
import { isUuid } from "@/lib/uuid";
import type { MissedCartLine } from "./schema";

/** At most this many lines, and option ids per line, are read from a capture. */
export const MAX_CAPTURED_LINES = 30;
export const MAX_CAPTURED_OPTIONS = 20;

type RawLine = { productId: string; variantId?: string; quantity: number; selectedOptionIds: string[]; dimensions?: MissedCartLine["dimensions"] };

/** Only ids, quantity and dimensions are read from the browser; anything else it sent is ignored. */
function parseLines(raw: unknown): RawLine[] {
  if (!Array.isArray(raw)) return [];
  const out: RawLine[] = [];
  for (const item of raw.slice(0, MAX_CAPTURED_LINES)) {
    if (typeof item !== "object" || item === null) continue;
    const l = item as Record<string, unknown>;
    const quantity = Number(l.quantity);
    if (!isUuid(l.productId) || !Number.isInteger(quantity) || quantity < 1 || quantity > 999) continue;
    if (l.variantId !== undefined && l.variantId !== null && !isUuid(l.variantId)) continue;
    const options = Array.isArray(l.selectedOptionIds) ? l.selectedOptionIds.slice(0, MAX_CAPTURED_OPTIONS) : [];
    if (!options.every(isUuid)) continue;
    const dims = typeof l.dimensions === "object" && l.dimensions !== null ? (l.dimensions as Record<string, unknown>) : null;
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v < 1e7 ? v : undefined);
    out.push({
      productId: l.productId as string,
      ...(typeof l.variantId === "string" ? { variantId: l.variantId } : {}),
      quantity,
      selectedOptionIds: [...new Set(options as string[])],
      ...(dims ? { dimensions: { lengthMm: num(dims.lengthMm), widthMm: num(dims.widthMm), thicknessMm: num(dims.thicknessMm) } } : {}),
    });
  }
  return out;
}

/**
 * The captured cart, rebuilt from this store's catalogue (review fix): names and
 * the unit price are the catalogue's — the published product (or its active
 * variant), plus the deltas of options that belong to that product, at the
 * branch's price override when it has one. A line naming anything unknown,
 * unpublished, or not this product's is dropped. Informational: placement
 * recomputes everything.
 */
export async function cartFromCatalogue(tx: Tx, branchId: string | null, raw: unknown): Promise<MissedCartLine[]> {
  const lines = parseLines(raw);
  if (lines.length === 0) return [];
  const productIds = [...new Set(lines.map((l) => l.productId))];
  const variantIds = [...new Set(lines.flatMap((l) => (l.variantId ? [l.variantId] : [])))];
  const optionIds = [...new Set(lines.flatMap((l) => l.selectedOptionIds))];
  const [prods, variants, options, overrides] = await Promise.all([
    tx.select().from(products).where(and(inArray(products.id, productIds), eq(products.isPublished, true))),
    variantIds.length ? tx.select().from(productVariants).where(and(inArray(productVariants.id, variantIds), eq(productVariants.isActive, true))) : [],
    optionIds.length
      ? tx.select({ id: modifierOptions.id, priceDelta: modifierOptions.priceDelta, productId: modifierGroups.productId })
        .from(modifierOptions).innerJoin(modifierGroups, eq(modifierGroups.id, modifierOptions.modifierGroupId))
        .where(inArray(modifierOptions.id, optionIds))
      : [],
    branchId
      ? tx.select().from(branchProductAvailability).where(and(eq(branchProductAvailability.branchId, branchId), inArray(branchProductAvailability.productId, productIds)))
      : [],
  ]);
  const out: MissedCartLine[] = [];
  for (const l of lines) {
    const p = prods.find((x) => x.id === l.productId);
    if (!p) continue;
    const v = l.variantId ? variants.find((x) => x.id === l.variantId && x.productId === p.id) : undefined;
    if (l.variantId && !v) continue;
    const opts = l.selectedOptionIds.map((id) => options.find((o) => o.id === id && o.productId === p.id));
    if (opts.some((o) => !o)) continue;
    const override = overrides.find((o) => o.productId === p.id)?.priceOverride;
    const base = v ? Number(v.price) : Number(override ?? p.basePrice);
    const unit = base + opts.reduce((s, o) => s + Number(o!.priceDelta), 0);
    out.push({
      productId: p.id,
      ...(v ? { variantId: v.id } : {}),
      quantity: l.quantity,
      selectedOptionIds: l.selectedOptionIds,
      ...(l.dimensions ? { dimensions: l.dimensions } : {}),
      nameEn: v ? `${p.nameEn} — ${v.nameEn}` : p.nameEn,
      nameAr: v ? `${p.nameAr} — ${v.nameAr}` : p.nameAr,
      unitPrice: Math.round(unit * 100) / 100,
    });
  }
  return out;
}
