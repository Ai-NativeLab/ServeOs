import type { StorefrontEvent } from "@/lib/tracking/events";
import { deriveSource, readAttribution } from "@/lib/tracking/attribution";

/**
 * The storefront's first-party funnel beacon (G14, spec A3, A5, A6). Client-safe.
 *
 * It sends ONLY an event name, a product id and — on a visit — the campaign
 * label the session arrived with. No name, phone, email or address ever
 * leaves the page through it. It does not wait for advertising consent: the
 * recording is first-party aggregate measurement (spec A3, an assumption for
 * the owner to confirm). If that assumption is withdrawn for a market, gate
 * `sendFunnelBeacon` on `serveos_consent=granted` here — the only switch.
 */
export const BEACON_EVENTS = ["visit", "product_view", "add_to_cart", "checkout_start"] as const;
export type BeaconEventName = (typeof BEACON_EVENTS)[number];
export const BEACON_PATH = "/api/funnel";
export const BEACON_MAX_BYTES = 1024;

export type BeaconPayload = { e: BeaconEventName; p?: string; s?: string; c?: string };

/** The beacon a storefront event produces, if any. */
export function beaconForEvent(event: StorefrontEvent): BeaconPayload | null {
  const first = "items" in event ? event.items[0]?.id : undefined;
  if (event.name === "view_content" && first) return { e: "product_view", p: first };
  if (event.name === "add_to_cart" && first) return { e: "add_to_cart", p: first };
  // A checkout covers the whole cart; the first line names one product for
  // the per-product report, the session carries the step.
  if (event.name === "initiate_checkout" && first) return { e: "checkout_start", p: first };
  return null;
}

export function visitBeacon(attribution: Parameters<typeof deriveSource>[0]): BeaconPayload {
  const c = attribution?.utmCampaign ?? undefined;
  return { e: "visit", s: deriveSource(attribution), ...(c ? { c } : {}) };
}

export function sendFunnelBeacon(payload: BeaconPayload): void {
  if (typeof window === "undefined") return;
  try {
    const body = JSON.stringify(payload);
    if (body.length > BEACON_MAX_BYTES) return;
    const blob = new Blob([body], { type: "text/plain;charset=UTF-8" });
    if (typeof navigator.sendBeacon === "function" && navigator.sendBeacon(BEACON_PATH, blob)) return;
    void fetch(BEACON_PATH, { method: "POST", body, keepalive: true, credentials: "same-origin", headers: { "content-type": "text/plain;charset=UTF-8" } }).catch(() => {});
  } catch {
    // Measurement must never break the storefront.
  }
}

/** Called on every storefront navigation; the server keeps one visit per session. */
export function sendVisitBeacon(): void {
  sendFunnelBeacon(visitBeacon(readAttribution()));
}
