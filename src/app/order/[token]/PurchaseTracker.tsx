"use client";
import { useEffect, useSyncExternalStore } from "react";
import { emitStorefrontEvent } from "@/lib/tracking/events";
import { claimPurchaseReport, type PurchaseFacts } from "@/lib/tracking/purchase";
import { readConsent, subscribeConsent } from "@/lib/tracking/consent-browser";

const noConsentOnServer = () => null;

/**
 * G1: the browser purchase, once per order per browser, and only once the
 * shopper has accepted — an order viewed before that is not marked as
 * reported, so accepting on this page still reports it. The event id is
 * `purchase-<orderId>`, the same one the server relay sends, so a reload, a
 * second tab or the server copy all deduplicate at the vendor as well.
 */
export function PurchaseTracker({ purchase }: { purchase: PurchaseFacts }) {
  const consent = useSyncExternalStore(subscribeConsent, readConsent, noConsentOnServer);
  useEffect(() => {
    let storage: Storage | null = null;
    try {
      storage = window.localStorage;
    } catch {
      storage = null;
    }
    if (claimPurchaseReport(storage, purchase.orderId, consent)) emitStorefrontEvent({ name: "purchase", ...purchase });
  }, [purchase, consent]);
  return null;
}
