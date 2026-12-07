/** Cross-sell display rules (conversion spec §4). Pure and client-safe. */

/** How many suggestions a product or a cart shows. */
export const SUGGESTIONS_SHOWN = 4;

/**
 * The cart's suggestions (pure, shared with the storefront): every cart
 * product's suggestions in cart order, without what is already in the cart,
 * de-duplicated, at most `SUGGESTIONS_SHOWN`.
 */
export function cartSuggestions(map: Record<string, string[]>, cartProductIds: string[]): string[] {
  const inCart = new Set(cartProductIds);
  const out: string[] = [];
  for (const id of cartProductIds) {
    for (const s of map[id] ?? []) {
      if (!inCart.has(s) && !out.includes(s)) out.push(s);
      if (out.length >= SUGGESTIONS_SHOWN) return out;
    }
  }
  return out;
}
