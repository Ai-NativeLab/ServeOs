/**
 * The first-party visitor id (G1, issue #223): a random UUID the storefront
 * sets on a shopper's first visit and the order keeps with its attribution, so
 * the merchant can tell a returning shopper's orders apart from a new one's.
 *
 * Strictly first-party and never shared: it is a host-only cookie (no
 * `Domain`, so neither other stores nor the dashboard see it), it is not a
 * vendor cookie, and no relay payload or vendor call ever carries it. It is
 * therefore set regardless of advertising consent — the legal-basis
 * assumption behind that is recorded in the G1 spec (D16) for the owner to
 * confirm. Client-safe: the order route reads the same cookie.
 */
export const VISITOR_COOKIE = "serveos_vid";
/** Thirteen months, the usual ceiling for a measurement cookie. */
export const VISITOR_MAX_AGE_SECONDS = 395 * 24 * 60 * 60;
const MAX_AGE_SECONDS = VISITOR_MAX_AGE_SECONDS;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function parseVisitorId(value: string | null | undefined): string | null {
  return typeof value === "string" && UUID.test(value) ? value.toLowerCase() : null;
}

export function visitorIdCookieString(id: string, secure: boolean): string {
  return `${VISITOR_COOKIE}=${id}; Path=/; Max-Age=${MAX_AGE_SECONDS}; SameSite=Lax${secure ? "; Secure" : ""}`;
}

function fromCookieHeader(header: string): string | null {
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq > 0 && part.slice(0, eq).trim() === VISITOR_COOKIE) return parseVisitorId(part.slice(eq + 1).trim());
  }
  return null;
}

/** Returns the visitor id in `jar` (a `document`), issuing one if it has none. */
export function ensureVisitorIdIn(jar: { cookie: string }, secure: boolean, newId: () => string): string {
  const existing = fromCookieHeader(jar.cookie);
  if (existing) return existing;
  const id = newId();
  jar.cookie = visitorIdCookieString(id, secure);
  return id;
}

/** Browser side: called on every storefront page; a no-op after the first. */
export function ensureVisitorId(): void {
  try {
    ensureVisitorIdIn(document, window.location.protocol === "https:", () => crypto.randomUUID());
  } catch {
    // Cookies or crypto unavailable: the order simply carries no visitor id.
  }
}
