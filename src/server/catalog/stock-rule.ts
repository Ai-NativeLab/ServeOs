/**
 * The storefront's in-stock rule, in one place (the published menu and the
 * G9 back-in-stock sweep both ask it). A product with active variants is in
 * stock while ANY of them is (a variant with no stock figure is untracked,
 * so always available); otherwise a tracked product needs stock above zero,
 * and an untracked one is always in stock.
 */
export function isProductInStock(
  product: { trackStock: boolean; stockQuantity: number | null },
  activeVariants: Array<{ stockQuantity: number | null }>,
): boolean {
  if (activeVariants.length > 0) return activeVariants.some((v) => v.stockQuantity === null || v.stockQuantity > 0);
  return product.trackStock ? (product.stockQuantity ?? 0) > 0 : true;
}
