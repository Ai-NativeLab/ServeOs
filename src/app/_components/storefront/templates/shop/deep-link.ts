/**
 * A product a section card links to (`/?product=<id>`, #238): the product to
 * open, and the query string without the parameter (so a reload does not
 * re-open it). Null when the address names no product.
 */
export function deepLinkedProduct<P extends { id: string }>(
  search: string,
  categories: readonly { products: readonly P[] }[],
): { product: P | null; search: string } | null {
  const params = new URLSearchParams(search);
  const wanted = params.get("product");
  if (!wanted) return null;
  params.delete("product");
  const qs = params.toString();
  const product = categories.flatMap((c) => c.products).find((p) => p.id === wanted) ?? null;
  return { product, search: qs ? `?${qs}` : "" };
}
