/**
 * The checkout's side of missed-order capture (G5, #228): what a snapshot
 * carries and how it leaves the page. Fire-and-forget — a capture can never
 * hold up or fail a checkout.
 */
export const MISSED_DEBOUNCE_MS = 20_000;
const URL_PATH = "/api/missed-orders";

export type MissedSnapshot = {
  slug: string;
  branchId: string;
  reason: "abandoned" | "validation_failed" | "refused";
  reasonDetail?: string;
  customerName: string;
  customerPhone: string;
  whatsappConsent: boolean;
  lines: Array<{
    productId: string; variantId?: string; quantity: number; selectedOptionIds: string[];
    dimensions?: { lengthMm?: number; widthMm?: number; thicknessMm?: number };
    nameEn: string; nameAr: string; unitPrice: number;
  }>;
  formValues: {
    fulfillmentType: "pickup" | "delivery"; areaId: string | null; areaName: string | null;
    addressText: string | null; notes: string; paymentMethod: string;
    answers: Array<{ key: string; labelEn: string; labelAr: string; value: string }>;
  };
  source: { locale: "en" | "ar"; path: string; referrerHost: string | null; sessionId: string };
};

export function sendMissedSnapshot(snapshot: MissedSnapshot, opts: { beacon?: boolean } = {}): void {
  const body = JSON.stringify(snapshot);
  try {
    if (opts.beacon && typeof navigator !== "undefined" && typeof navigator.sendBeacon === "function") {
      navigator.sendBeacon(URL_PATH, new Blob([body], { type: "application/json" }));
      return;
    }
    void fetch(URL_PATH, { method: "POST", headers: { "content-type": "application/json" }, body, keepalive: true }).catch(() => {});
  } catch { /* never let a capture break the checkout */ }
}
