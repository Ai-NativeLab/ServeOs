/**
 * The exit or idle offer's trigger rules (conversion spec §5). Pure, so the
 * rules are tested without a browser.
 */

/** The DOM event the offer dispatches to hand its code to the coupon field. */
export const EXIT_OFFER_EVENT = "serveos:exit-offer-code";
/** sessionStorage key: the offer is shown at most once per browser session. */
export const EXIT_OFFER_SESSION_KEY = "serveos.exitOffer.shown";
/** sessionStorage key: this tab's checkout session, the key the code endpoint
 *  rate-limits by. A random id, nothing about the shopper. */
export const CHECKOUT_SESSION_KEY = "serveos.checkout.session";
/** Where the offer asks for its code once it fires. */
export const EXIT_OFFER_ENDPOINT = "/api/storefront/exit-offer";
/** On a touch device: this long without any interaction counts as leaving. */
export const IDLE_MS = 45_000;

/** Desktop exit intent: the pointer left the window through its top edge. */
export function isExitIntent(e: { clientY: number; relatedTarget: unknown }): boolean {
  return e.relatedTarget === null && e.clientY <= 0;
}

export type ExitTrigger = "exit_intent" | "idle";

/** Which trigger this device uses: phones and tablets have no pointer to leave with. */
export function triggerFor(env: { coarsePointer: boolean; hoverNone: boolean }): ExitTrigger {
  return env.coarsePointer || env.hoverNone ? "idle" : "exit_intent";
}

/** Whether to show now: enabled, not yet shown this session. */
export function mayShow(opts: { enabled: boolean; alreadyShown: boolean }): boolean {
  return opts.enabled && !opts.alreadyShown;
}
