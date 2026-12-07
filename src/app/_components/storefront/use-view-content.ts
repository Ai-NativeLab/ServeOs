"use client";
import { useEffect } from "react";
import { emitStorefrontEvent } from "@/lib/tracking/events";

/** G1: opening a product's sheet is a `view_content` event (once per opening). */
export function useViewContent(product: { id: string; nameEn: string; effectivePrice: number } | null): void {
  const id = product?.id ?? null;
  useEffect(() => {
    if (!product) return;
    emitStorefrontEvent({
      name: "view_content",
      items: [{ id: product.id, name: product.nameEn, price: product.effectivePrice, quantity: 1 }],
      value: product.effectivePrice,
    });
    // Keyed on the product id: a re-render of the same open sheet is not a new view.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id]);
}
