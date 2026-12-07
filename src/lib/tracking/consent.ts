/**
 * The shopper's advertising-consent choice (G1, D5).
 *
 * DEFAULT: NO CONSENT. Until a shopper presses Accept on the storefront notice,
 * no vendor script loads in the browser and nothing is relayed server-side.
 * Declining is remembered exactly as firmly as accepting, so a shopper who said
 * no is not asked again on every page. The owner may relax this per market
 * later; today the notice is the only switch.
 *
 * Client-safe: the server reads the same cookie from the request.
 */
export const CONSENT_COOKIE = "serveos_consent";
export type ConsentChoice = "granted" | "denied";

const ONE_YEAR_SECONDS = 365 * 24 * 60 * 60;

export function parseConsent(value: string | null | undefined): ConsentChoice | null {
  return value === "granted" || value === "denied" ? value : null;
}

export function consentFromCookieHeader(header: string | null | undefined): ConsentChoice | null {
  if (!header) return null;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    if (part.slice(0, eq).trim() === CONSENT_COOKIE) return parseConsent(part.slice(eq + 1).trim());
  }
  return null;
}

/** Only an explicit acceptance is consent. */
export function hasAdConsent(choice: ConsentChoice | null): boolean {
  return choice === "granted";
}

export function consentCookieString(choice: ConsentChoice, secure: boolean): string {
  return `${CONSENT_COOKIE}=${choice}; Path=/; Max-Age=${ONE_YEAR_SECONDS}; SameSite=Lax${secure ? "; Secure" : ""}`;
}

/**
 * WITHDRAWAL. The first-party cookies the storefront's tags set in the
 * shopper's browser, by name or name prefix:
 *  - Meta Pixel: `_fbp`, `_fbc` (developers.facebook.com/docs/marketing-api/conversions-api/parameters/fbp-and-fbc)
 *  - TikTok Pixel: `_ttp`, `ttcsid`, `ttcsid_<pixel>`, `_tt_enable_cookie`
 *    (ads.tiktok.com/help/article/using-cookies-with-tiktok-pixel)
 *  - Google Analytics 4: `_ga`, `_ga_<container>` (support.google.com/analytics/answer/11397207)
 *  - Snap Pixel: `_scid`, `_scid_r`, `_sctr`, `_scsid` — Snap publishes no
 *    cookie list; these are the names Snap's script is observed to set.
 * Third-party cookies on the vendors' own domains cannot be removed from here.
 */
const VENDOR_COOKIES: (string | RegExp)[] = [
  "_fbp", "_fbc",
  "_ttp", "ttcsid", /^ttcsid_/, "_tt_enable_cookie",
  "_ga", /^_ga_/,
  "_scid", "_scid_r", "_sctr", "_scsid",
];

export function vendorCookieNames(header: string | null | undefined): string[] {
  if (!header) return [];
  const names = header.split(";").map((p) => p.split("=")[0].trim()).filter(Boolean);
  return [...new Set(names)].filter((n) => VENDOR_COOKIES.some((m) => (typeof m === "string" ? m === n : m.test(n))));
}

/** The host itself and each parent domain, short of the top-level label. */
function cookieDomains(hostname: string): string[] {
  const labels = hostname.split(".");
  const out: string[] = [];
  for (let i = 0; i < labels.length - 1; i++) out.push(labels.slice(i).join("."));
  return out;
}

/**
 * Every `document.cookie` write a withdrawal makes: the recorded decline, then
 * an expiry for each vendor cookie as host-only and on each domain a tag may
 * have scoped it to (Google and Meta default to the highest settable domain).
 */
export function withdrawalCookieWrites(header: string | null | undefined, hostname: string, secure: boolean): string[] {
  const writes = [consentCookieString("denied", secure)];
  for (const name of vendorCookieNames(header)) {
    writes.push(`${name}=; Path=/; Max-Age=0`);
    for (const domain of cookieDomains(hostname)) writes.push(`${name}=; Path=/; Max-Age=0; Domain=${domain}`);
  }
  return writes;
}
