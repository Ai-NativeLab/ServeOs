import { isDimensionalUom, type UnitOfMeasure } from "@/server/catalog/uom-values";
import { localizedText, type Locale } from "@/lib/i18n";
import { catalogItemId, emitStorefrontEvent } from "@/lib/tracking/events";

/** G1: every add to the cart is an `add_to_cart` event. Emitting is free — the
 *  tracking root decides (consent, configured tags) whether it leaves the page. */
function trackAdd(item: { productId: string; variantId?: string | null }, name: string, unitPrice: number, quantity: number): void {
  if (quantity <= 0) return;
  emitStorefrontEvent({
    name: "add_to_cart",
    items: [{ id: catalogItemId(item), productId: item.productId, name, price: unitPrice, quantity }],
    value: Math.round(unitPrice * quantity * 100) / 100,
  });
}

export type CartLine = {
  productId: string;
  variantId?: string;
  variantNameEn?: string;
  variantNameAr?: string;
  nameEn: string;
  nameAr: string;
  quantity: number;
  unitPrice: number; // base + selected modifier deltas, for display only
  selectedOptionIds: string[];
  modifierSummaryEn: string;
  /** Arabic twin of the summary. Optional: carts saved before the storefront
   *  was translated have none, and fall back to the English one. */
  modifierSummaryAr?: string;
  /** P4: the cut-list dimensions this line was priced from (client-computed
   *  preview; the server re-derives unitPrice from these at placeOrder). */
  dimensions?: { lengthMm?: number; widthMm?: number; thicknessMm?: number };
  /** P3: prescription-only medicine requiring prescription upload at checkout */
  requiresPrescription?: boolean;
};

export type Cart = { branchId: string | null; lines: CartLine[] };

/** The line's product name in the shopper's language (Arabic falls back to English). */
export function lineName(line: Pick<CartLine, "nameEn" | "nameAr">, locale: Locale): string {
  return localizedText(locale, line.nameEn, line.nameAr);
}

/** The line's chosen options / variant in the shopper's language. */
export function lineSummary(line: Pick<CartLine, "modifierSummaryEn" | "modifierSummaryAr">, locale: Locale): string {
  return localizedText(locale, line.modifierSummaryEn, line.modifierSummaryAr);
}

const KEY = "serveos.cart";

export function cartSubtotal(lines: CartLine[]): number {
  return lines.reduce((s, l) => s + l.unitPrice * l.quantity, 0);
}

export function loadCart(): Cart {
  if (typeof window === "undefined") return { branchId: null, lines: [] };
  try {
    const raw = window.localStorage.getItem(KEY);
    return raw ? (JSON.parse(raw) as Cart) : { branchId: null, lines: [] };
  } catch {
    return { branchId: null, lines: [] };
  }
}

export function saveCart(cart: Cart): void {
  if (typeof window === "undefined") return;
  window.localStorage.setItem(KEY, JSON.stringify(cart));
  window.dispatchEvent(new Event("serveos-cart-changed"));
}

export function clearCart(): void {
  if (typeof window === "undefined") return;
  window.localStorage.removeItem(KEY);
  window.dispatchEvent(new Event("serveos-cart-changed"));
}

function sameOptions(a: string[], b: string[]): boolean {
  if (a.length !== b.length) return false;
  const set = new Set(a);
  return b.every((id) => set.has(id));
}

/** Two dimensional lines are the same purchase only if every measurement
 * matches — a 2.4m cut and a 1m cut of the same sheet are different lines,
 * never quantities of one another. */
function sameDimensions(a?: CartLine["dimensions"], b?: CartLine["dimensions"]): boolean {
  return (a?.lengthMm ?? null) === (b?.lengthMm ?? null)
    && (a?.widthMm ?? null) === (b?.widthMm ?? null)
    && (a?.thicknessMm ?? null) === (b?.thicknessMm ?? null);
}

/** Pure merge: same product + same option set (order-insensitive) + same
 * dimensions (if any) adds quantities; a branch change resets the cart first. */
export function mergeLine(current: Cart, branchId: string | null, line: CartLine): Cart {
  const cart: Cart = current.branchId && current.branchId !== branchId
    ? { branchId, lines: [] }
    : { branchId: branchId ?? current.branchId, lines: [...current.lines] };
  const i = cart.lines.findIndex(
    (l) =>
      l.productId === line.productId &&
      (l.variantId ?? null) === (line.variantId ?? null) &&
      sameOptions(l.selectedOptionIds, line.selectedOptionIds) &&
      sameDimensions(l.dimensions, line.dimensions),
  );
  if (i >= 0) cart.lines[i] = { ...cart.lines[i], quantity: cart.lines[i].quantity + line.quantity };
  else cart.lines.push(line);
  return cart;
}

/** Pure quantity update; quantity ≤ 0 removes the line. */
export function withLineQuantity(cart: Cart, index: number, quantity: number): Cart {
  if (!cart.lines[index]) return cart;
  const lines = [...cart.lines];
  if (quantity <= 0) lines.splice(index, 1);
  else lines[index] = { ...lines[index], quantity };
  return { ...cart, lines };
}

/** Adds a line (merging duplicates). If the branch changed, the cart resets first. */
export function addLine(branchId: string | null, line: CartLine): Cart {
  const cart = mergeLine(loadCart(), branchId, line);
  saveCart(cart);
  trackAdd(line, line.nameEn, line.unitPrice, line.quantity);
  return cart;
}

export function setLineQuantity(index: number, quantity: number): Cart {
  const cart = withLineQuantity(loadCart(), index, quantity);
  saveCart(cart);
  return cart;
}

export function removeLine(index: number): Cart {
  return setLineQuantity(index, 0);
}

/** A cart belonging to another branch is reset by the next add (see
 * mergeLine), so from this branch's point of view it holds nothing. */
function isOtherBranchCart(cart: Cart, branchId: string | null): boolean {
  return cart.branchId !== null && cart.branchId !== branchId;
}

function isSimpleLineOf(productId: string) {
  return (l: CartLine) =>
    l.productId === productId && !l.variantId && l.selectedOptionIds.length === 0 && !l.dimensions;
}

/** Quantity of the simple (unconfigured) line for a product in the cart, as
 * seen from `branchId`. A cart for a different branch counts as empty. */
export function getSimpleProductQuantity(cart: Cart, productId: string, branchId: string | null): number {
  if (isOtherBranchCart(cart, branchId)) return 0;
  return cart.lines.find(isSimpleLineOf(productId))?.quantity ?? 0;
}

/** Returns true if a product requires configuration (modifiers, retail variants, or cut dimensions). */
export function isProductConfigurable(product: {
  modifierGroups?: unknown[];
  variants?: unknown[];
  unitOfMeasure?: string | null;
}): boolean {
  if (product.modifierGroups && product.modifierGroups.length > 0) return true;
  if (product.variants && product.variants.length > 0) return true;
  return !!product.unitOfMeasure && isDimensionalUom(product.unitOfMeasure as UnitOfMeasure);
}

/** Pure function to increment or decrement a simple product's quantity in the
 * cart. Increments go through mergeLine so a branch change resets the cart
 * exactly as the sheet's "Add" does; a decrement never touches another
 * branch's cart. */
export function changeSimpleProductQuantity(
  current: Cart,
  branchId: string | null,
  product: { id: string; nameEn: string; nameAr: string; effectivePrice: number },
  delta: number,
): Cart {
  if (delta > 0) {
    return mergeLine(current, branchId, {
      productId: product.id,
      nameEn: product.nameEn,
      nameAr: product.nameAr,
      quantity: delta,
      unitPrice: product.effectivePrice,
      selectedOptionIds: [],
      modifierSummaryEn: "",
    });
  }

  if (delta < 0 && !isOtherBranchCart(current, branchId)) {
    const idx = current.lines.findIndex(isSimpleLineOf(product.id));
    if (idx >= 0) return withLineQuantity(current, idx, current.lines[idx].quantity + delta);
  }

  return current;
}

/** Impure helper that updates a simple product's quantity, persists to localStorage, and emits the cart change event. */
export function updateSimpleProductQuantity(
  branchId: string | null,
  product: { id: string; nameEn: string; nameAr: string; effectivePrice: number },
  delta: number,
): Cart {
  const cart = changeSimpleProductQuantity(loadCart(), branchId, product, delta);
  saveCart(cart);
  if (delta > 0) trackAdd({ productId: product.id }, product.nameEn, product.effectivePrice, delta);
  return cart;
}
