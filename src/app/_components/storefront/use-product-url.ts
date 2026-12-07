"use client";
import { useEffect, useRef } from "react";
import { productPath } from "@/lib/seo/urls";

/**
 * G2: while a product's sheet is open the address bar shows the product's own
 * URL, so "copy link" or a share gives `/p/<slug>`; closing it restores the
 * page the shopper was on. `replaceState`, not a navigation: nothing reloads.
 */
export function useProductUrl(product: { slug?: string } | null): void {
  const before = useRef<string | null>(null);
  const slug = product?.slug ?? null;
  useEffect(() => {
    if (!slug) return;
    const here = window.location.pathname + window.location.search;
    const target = productPath(slug) + window.location.search;
    if (here !== target) {
      before.current = here;
      window.history.replaceState(window.history.state, "", target);
    }
    return () => {
      if (before.current !== null) {
        window.history.replaceState(window.history.state, "", before.current);
        before.current = null;
      }
    };
  }, [slug]);
}
