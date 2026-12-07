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
