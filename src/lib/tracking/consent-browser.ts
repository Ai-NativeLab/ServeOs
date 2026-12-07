import { consentCookieString, consentFromCookieHeader, withdrawalCookieWrites, type ConsentChoice } from "./consent";

/**
 * The shopper's consent choice as a browser store (G1, D5). Shared by the
 * tracking root and the confirmation page, so both react to the same choice.
 * Browser-only: every function touches `document` or `window`.
 */
const CONSENT_CHANGED = "serveos-consent-changed";

export function subscribeConsent(onChange: () => void): () => void {
  window.addEventListener(CONSENT_CHANGED, onChange);
  return () => window.removeEventListener(CONSENT_CHANGED, onChange);
}

export const readConsent = (): ConsentChoice | null => consentFromCookieHeader(document.cookie);

/**
 * Records a choice. Withdrawing an earlier acceptance also expires the vendor
 * cookies the tags set and reloads the page, so no vendor script that already
 * ran keeps running: the next page renders without any of them, and an order
 * placed from here on carries no consent, so nothing is relayed server-side.
 */
export function recordConsent(choice: ConsentChoice): void {
  const secure = window.location.protocol === "https:";
  const withdrawing = choice === "denied" && readConsent() === "granted";
  if (withdrawing) {
    for (const write of withdrawalCookieWrites(document.cookie, window.location.hostname, secure)) document.cookie = write;
    window.location.reload();
    return;
  }
  document.cookie = consentCookieString(choice, secure);
  window.dispatchEvent(new Event(CONSENT_CHANGED));
}
