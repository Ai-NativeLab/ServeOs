/**
 * The checkout's side of missed-order capture (G5, #228): what a snapshot
 * carries and how it leaves the page. Fire-and-forget — a capture can never
 * hold up or fail a checkout.
 */
export const MISSED_DEBOUNCE_MS = 20_000;
const URL_PATH = "/api/missed-orders";

export type MissedSnapshot = {
  /** The checkout token this page was served with; the server reads the store and session from it. */
  checkoutToken: string;
  branchId: string;
  reason: "abandoned" | "validation_failed" | "refused";
  reasonDetail?: string;
  customerName: string;
  customerPhone: string;
  whatsappConsent: boolean;
  /** Ids and quantities only: the server takes names and prices from the catalogue. */
  lines: Array<{
    productId: string; variantId?: string; quantity: number; selectedOptionIds: string[];
    dimensions?: { lengthMm?: number; widthMm?: number; thicknessMm?: number };
  }>;
  formValues: {
    fulfillmentType: "pickup" | "delivery"; areaId: string | null; areaName: string | null;
    addressText: string | null; notes: string; paymentMethod: string; paymentReference: string | null;
    answers: Array<{ key: string; labelEn: string; labelAr: string; value: string }>;
  };
  source: { locale: "en" | "ar"; path: string; referrerHost: string | null };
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

/**
 * When the page may send a snapshot (review fix). Debounced while the shopper
 * types; once on leaving the page; at once for a refused submit. From the
 * moment submit starts nothing is sent — the order request carries the
 * attempt, and the server keeps it if it is refused — and after the order is
 * placed nothing is ever sent again. A submit that did not place the order
 * resumes capture. An identical snapshot is not sent twice.
 */
export function createMissedCapture<S>(
  send: (snapshot: S, beacon: boolean) => void, debounceMs = MISSED_DEBOUNCE_MS,
) {
  let state: "capturing" | "submitting" | "placed" = "capturing";
  let timer: ReturnType<typeof setTimeout> | null = null;
  let last = "";
  const cancel = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };
  const emit = (snapshot: S, beacon: boolean) => {
    if (state !== "capturing") return;
    const key = JSON.stringify(snapshot);
    if (key === last) return;
    last = key;
    send(snapshot, beacon);
  };
  return {
    changed(snapshot: () => S) {
      cancel();
      if (state !== "capturing") return;
      timer = setTimeout(() => { timer = null; emit(snapshot(), false); }, debounceMs);
    },
    cancel,
    pageHidden(snapshot: () => S) { emit(snapshot(), true); },
    refused(snapshot: S) { emit(snapshot, false); },
    submitStarted() { cancel(); if (state === "capturing") state = "submitting"; },
    submitFailed() { if (state === "submitting") state = "capturing"; },
    placed() { cancel(); state = "placed"; },
  };
}
