/**
 * The strict shape of each vendor's public id. An id that does not match is
 * DROPPED, never escaped: these values end up in a script URL in every
 * storefront page, so the only safe tenant text is text that cannot contain a
 * quote, angle bracket, ampersand or whitespace at all.
 *
 * Client-safe (no server imports): the storefront re-checks what it was given.
 */
export type TrackingVendor = "meta" | "tiktok" | "snap" | "ga4" | "gtm";

const PATTERNS: Record<TrackingVendor, RegExp> = {
  // Meta pixel ids are numeric (15–16 digits today); a little headroom either way.
  meta: /^\d{10,20}$/,
  // TikTok pixel codes are upper-case alphanumeric (20 characters today).
  tiktok: /^[A-Z0-9]{15,30}$/,
  // Snap pixel ids are UUIDs (8-4-4-4-12 hex).
  snap: /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
  ga4: /^G-[A-Z0-9]{4,16}$/,
  gtm: /^GTM-[A-Z0-9]{4,12}$/,
};

export function validTrackingId(vendor: TrackingVendor, value: string | null | undefined): boolean {
  return typeof value === "string" && PATTERNS[vendor].test(value);
}

/** The ids a storefront may load. Every field is either a valid id or null. */
export type PublicTrackingConfig = {
  metaPixelId: string | null;
  tiktokPixelId: string | null;
  snapPixelId: string | null;
  ga4MeasurementId: string | null;
  gtmContainerId: string | null;
};

export function sanitizePublicTrackingConfig(raw: PublicTrackingConfig): PublicTrackingConfig {
  const keep = (vendor: TrackingVendor, v: string | null) => (validTrackingId(vendor, v) ? v : null);
  return {
    metaPixelId: keep("meta", raw.metaPixelId),
    tiktokPixelId: keep("tiktok", raw.tiktokPixelId),
    snapPixelId: keep("snap", raw.snapPixelId),
    ga4MeasurementId: keep("ga4", raw.ga4MeasurementId),
    gtmContainerId: keep("gtm", raw.gtmContainerId),
  };
}

export function hasAnyTag(config: PublicTrackingConfig): boolean {
  return Object.values(config).some((v) => v !== null);
}
