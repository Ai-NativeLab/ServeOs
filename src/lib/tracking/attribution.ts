/**
 * Where a shopper came from (G1, D12). Captured in the browser on the first
 * page of a session, carried with the order POST, and re-sanitised on the
 * server — the browser is never trusted for shape or length.
 *
 * Captured regardless of advertising consent: it is the merchant's own,
 * first-party record of which campaign brought an order, and it reaches a
 * vendor only through the consent-gated relay.
 */
export type Attribution = {
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmTerm: string | null;
  utmContent: string | null;
  fbclid: string | null;
  ttclid: string | null;
  gclid: string | null;
  referrer: string | null;
  landingPath: string | null;
  /** Epoch milliseconds of the first page view (Meta's `fbc` creation time). */
  firstSeenAt: number | null;
};

export const ATTRIBUTION_KEY = "serveos_attr";
export const ATTRIBUTION_LIMITS = { param: 200, url: 500 } as const;

const PARAMS: [keyof Attribution, string][] = [
  ["utmSource", "utm_source"], ["utmMedium", "utm_medium"], ["utmCampaign", "utm_campaign"],
  ["utmTerm", "utm_term"], ["utmContent", "utm_content"],
  ["fbclid", "fbclid"], ["ttclid", "ttclid"], ["gclid", "gclid"],
];

export function captureAttribution(href: string, referrer: string, now: number): Attribution {
  const url = new URL(href);
  const out = Object.fromEntries(PARAMS.map(([k, p]) => [k, url.searchParams.get(p)])) as Attribution;
  let ref: string | null = null;
  try {
    if (referrer && new URL(referrer).host !== url.host) ref = referrer;
  } catch {
    ref = null;
  }
  return sanitizeAttribution({ ...out, referrer: ref, landingPath: url.pathname + url.search, firstSeenAt: now }) ?? {
    ...out, referrer: null, landingPath: url.pathname + url.search, firstSeenAt: now,
  };
}

// C0 and C1 control characters, plus the bidi overrides that could disguise text.
const CONTROL = /[\u0000-\u001f\u007f-\u009f‪-‮⁦-⁩]/g;

function clean(v: unknown, max: number): string | null {
  if (typeof v !== "string") return null;
  const s = v.replace(CONTROL, "").trim().slice(0, max).trim();
  return s === "" ? null : s;
}

function cleanReferrer(v: unknown): string | null {
  const s = clean(v, ATTRIBUTION_LIMITS.url);
  if (!s) return null;
  try {
    const u = new URL(s);
    return u.protocol === "http:" || u.protocol === "https:" ? s : null;
  } catch {
    return null;
  }
}

function cleanPath(v: unknown): string | null {
  const s = clean(v, ATTRIBUTION_LIMITS.url);
  return s && s.startsWith("/") && !s.startsWith("//") ? s : null;
}

const EARLIEST = Date.UTC(2020, 0, 1);

export function sanitizeAttribution(raw: unknown): Attribution | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const r = raw as Record<string, unknown>;
  const out = Object.fromEntries(PARAMS.map(([k]) => [k, clean(r[k], ATTRIBUTION_LIMITS.param)])) as Attribution;
  out.referrer = cleanReferrer(r.referrer);
  out.landingPath = cleanPath(r.landingPath);
  const seen = r.firstSeenAt;
  out.firstSeenAt = typeof seen === "number" && Number.isInteger(seen) && seen >= EARLIEST && seen <= Date.now() + 60_000 ? seen : null;
  const carriesSomething = PARAMS.some(([k]) => out[k] !== null) || out.referrer !== null || out.landingPath !== null;
  return carriesSomething ? out : null;
}

export const SOURCE_MAX = 50;

/**
 * One label for the orders list and its filter: lower-cased, at most
 * SOURCE_MAX characters, never blank. It may hold any text a campaign put in
 * `utm_source` (spaces, Arabic, punctuation); `parseSourceFilter` accepts all of it.
 */
export function deriveSource(a: Attribution | null): string {
  if (!a) return "direct";
  if (a.utmSource) return a.utmSource.toLowerCase().slice(0, SOURCE_MAX).trim();
  if (a.fbclid) return "facebook";
  if (a.ttclid) return "tiktok";
  if (a.gclid) return "google";
  if (a.referrer) {
    try {
      return new URL(a.referrer).hostname.replace(/^www\./, "").slice(0, SOURCE_MAX);
    } catch {
      return "referral";
    }
  }
  return "direct";
}

/** A source as the orders filter accepts it — anything `deriveSource` can
 *  produce, normalised the same way; anything else is "no filter". */
export function normalizeSourceFilter(raw: string | null | undefined): string | null {
  // `search`, not `test`: CONTROL is global, and `test` would keep its lastIndex.
  if (typeof raw !== "string" || raw.search(CONTROL) >= 0) return null;
  const s = raw.toLowerCase().trim();
  return s.length >= 1 && s.length <= SOURCE_MAX ? s : null;
}

/** Browser side: the session's attribution, captured on its first page. */
export function rememberAttribution(): void {
  try {
    if (window.sessionStorage.getItem(ATTRIBUTION_KEY)) return;
    window.sessionStorage.setItem(ATTRIBUTION_KEY, JSON.stringify(captureAttribution(window.location.href, document.referrer, Date.now())));
  } catch {
    // Storage refused: the order simply carries no attribution.
  }
}

export function readAttribution(): Attribution | null {
  try {
    const raw = window.sessionStorage.getItem(ATTRIBUTION_KEY);
    return raw ? sanitizeAttribution(JSON.parse(raw)) : null;
  } catch {
    return null;
  }
}
