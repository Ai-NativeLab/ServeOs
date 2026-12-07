"use client";
import { useEffect } from "react";
import { emitStorefrontEvent } from "@/lib/tracking/events";
import type { PurchaseFacts } from "@/lib/tracking/purchase";

const SENT_PREFIX = "serveos-purchase-tracked:";

/**
 * G1: the browser purchase, once per order per browser. The event id is
 * `purchase-<orderId>` — the same one the server relay sends — so a reload, a
 * second tab or the server copy all deduplicate at the vendor as well.
 */
export function PurchaseTracker({ purchase }: { purchase: PurchaseFacts }) {
  useEffect(() => {
    const key = SENT_PREFIX + purchase.orderId;
    try {
      if (window.localStorage.getItem(key)) return;
      window.localStorage.setItem(key, "1");
    } catch {
      // Storage refused (private mode): the shared event id still deduplicates.
    }
    emitStorefrontEvent({ name: "purchase", ...purchase });
  }, [purchase]);
  return null;
}
