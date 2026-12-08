"use client";
import { useEffect } from "react";
import { emitStorefrontEvent } from "@/lib/tracking/events";

/** G1: opening a product's sheet is a `view_content` event (once per opening).
 *  A product with variants has none chosen yet, so it is sent as the product
 *  group the feeds list its variants under (`item_group_id`). */
export function useViewContent(product: { id: string; nameEn: string; effectivePrice: number; variants?: unknown[] } | null): void {
  const id = product?.id ?? null;
  useEffect(() => {
    if (!product) return;
    emitStorefrontEvent({
      name: "view_content",
      items: [{ id: product.id, name: product.nameEn, price: product.effectivePrice, quantity: 1, ...(product.variants?.length ? { group: true } : {}) }],
      value: product.effectivePrice,
    });
    // Keyed on the product id: a re-render of the same open sheet is not a new view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
}
