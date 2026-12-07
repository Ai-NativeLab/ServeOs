import type { RateKind, RateRule } from "./rate-limits";

/**
 * Lifetimes and request limits for customer accounts (R7). One place, so the
 * numbers a customer is told in an email are the numbers the server enforces.
 * How the limits are counted is explained in `./rate-limits`.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** A reset link is the keys to the account: short-lived. */
export const PASSWORD_RESET_TTL_MS = HOUR;
/** A verification link only confirms a mailbox, and people open mail late. */
export const EMAIL_VERIFICATION_TTL_MS = DAY;

/** Reset emails one address can be sent per hour — bounds mailbox flooding. */
export const RESET_PER_CUSTOMER_HOURLY = 3;
/** Reset emails one client address can cause per hour, across all accounts. */
export const RESET_PER_IP_HOURLY = 10;
/** Verification emails one address can be sent per hour (registration's counts). */
export const VERIFICATION_PER_CUSTOMER_HOURLY = 4;
/** Verification emails one client address can cause per hour, across all accounts. */
export const VERIFICATION_PER_IP_HOURLY = 10;
/** Accounts one client address can try to create per hour. */
export const REGISTRATION_PER_IP_HOURLY = 5;
/** Phone codes one account can be sent per hour, and the pause between two. */
export const OTP_PER_CUSTOMER_HOURLY = 5;
export const OTP_RESEND_COOLDOWN_MS = MINUTE;
/** Phone codes one NUMBER can be sent per hour, across every account claiming it. */
export const OTP_PER_PHONE_HOURLY = 5;
/** Wrong passwords one address may be tried with before sign-in pauses, and for how long. */
export const LOGIN_FAILURES_PER_ACCOUNT = 10;
export const LOGIN_FAILURES_PER_IP = 30;
export const LOGIN_THROTTLE_WINDOW_MS = 15 * MINUTE;

/** Coupon codes one client address may try at the storefront per 15 minutes
 *  (#225 review #6) — plenty for a shopper with a handful of codes. */
export const COUPON_CHECKS_PER_IP = 10;
/** Coupon codes the whole store may be asked about per hour, from everywhere:
 *  the ceiling on guessing spread across many addresses. */
export const COUPON_CHECKS_PER_STORE_HOURLY = 500;

/** The longest window any rule counts over — what the purge must keep. */
export const LONGEST_RATE_WINDOW_MS = DAY;

export const RATE_RULES: Record<RateKind, RateRule[]> = {
  // An attempt counts whether or not it creates an account, so it also bounds
  // probing for which addresses are registered.
  registration: [
    { by: "ip", windowMs: HOUR, max: REGISTRATION_PER_IP_HOURLY, maxWithoutAddress: 3 },
    { by: "ip", windowMs: DAY, max: 20, maxWithoutAddress: 5 },
    { by: "target", windowMs: HOUR, max: 5 },
  ],
  email_verification: [
    { by: "target", windowMs: HOUR, max: VERIFICATION_PER_CUSTOMER_HOURLY },
    { by: "target", windowMs: DAY, max: 8 },
    { by: "ip", windowMs: HOUR, max: VERIFICATION_PER_IP_HOURLY, maxWithoutAddress: VERIFICATION_PER_CUSTOMER_HOURLY },
  ],
  password_reset: [
    { by: "target", windowMs: HOUR, max: RESET_PER_CUSTOMER_HOURLY },
    { by: "target", windowMs: DAY, max: 8 },
    { by: "ip", windowMs: HOUR, max: RESET_PER_IP_HOURLY, maxWithoutAddress: RESET_PER_CUSTOMER_HOURLY },
  ],
  // The target is the phone number: several accounts claiming one number
  // share its allowance, so nobody's handset can be flooded through sign-ups.
  phone_code: [
    { by: "customer", windowMs: HOUR, max: OTP_PER_CUSTOMER_HOURLY },
    { by: "target", windowMs: HOUR, max: OTP_PER_PHONE_HOURLY },
    { by: "target", windowMs: DAY, max: 10 },
    { by: "ip", windowMs: HOUR, max: 10, maxWithoutAddress: OTP_PER_PHONE_HOURLY },
  ],
  // The target is the STORE (one constant per tenant, see
  // promotions/storefront-check.ts), so the target rule is the per-store cap.
  coupon_check: [
    { by: "ip", windowMs: LOGIN_THROTTLE_WINDOW_MS, max: COUPON_CHECKS_PER_IP, maxWithoutAddress: 5 },
    { by: "ip", windowMs: DAY, max: 50, maxWithoutAddress: 20 },
    { by: "target", windowMs: HOUR, max: COUPON_CHECKS_PER_STORE_HOURLY },
  ],
  // Missed-order captures (G5, #228): the target is the shopper's phone key.
  // Over the limit the capture is dropped silently; the checkout is unaffected.
  missed_order_capture: [
    { by: "ip", windowMs: HOUR, max: 30, maxWithoutAddress: 10 },
    { by: "target", windowMs: DAY, max: 20 },
  ],
  // One constant target per store (missed-orders/capture.ts): the store-wide
  // ceiling on captures from every address and phone together.
  missed_order_store: [
    { by: "target", windowMs: DAY, max: 2000 },
  ],
  // Order protection phone codes at checkout (G6, #236): the target is the
  // shopper's phone key, so every checkout session claiming one number shares
  // its allowance and nobody's handset can be flooded through the storefront.
  // Counts a session's FIRST code to the number only (review fix): resends
  // are bounded per token and per session instead, so they cannot use it up.
  checkout_phone_code: [
    { by: "target", windowMs: HOUR, max: 5 },
    { by: "target", windowMs: DAY, max: 10 },
    { by: "ip", windowMs: HOUR, max: 10, maxWithoutAddress: 5 },
  ],
  // Per checkout token and per checkout session (G6 review fix): what one page
  // load — however often it refreshes its token — can make the store send.
  checkout_phone_code_token: [
    { by: "target", windowMs: DAY, max: 3 },
  ],
  checkout_phone_code_session: [
    { by: "target", windowMs: DAY, max: 5 },
  ],
  // Target `<session>|<phone key>`: present once that session sent the number
  // a code — the next one is a repeat, not a first.
  checkout_phone_code_session_phone: [
    { by: "target", windowMs: DAY, max: 1 },
  ],
  // Target `<phone key>|<address>`: one client address starts at most two of a
  // number's sessions an hour, so it cannot use up the number's allowance.
  checkout_phone_code_pair: [
    { by: "target", windowMs: HOUR, max: 2 },
  ],
  // Order submissions per checkout token id (G6 review fix; see
  // MAX_SUBMISSIONS_PER_CHECKOUT_TOKEN in @/server/risk/enforce).
  checkout_token_use: [
    { by: "target", windowMs: DAY, max: 8 },
  ],
  // One constant target per store: the store-wide allowance of codes sent.
  // Past it only a first code from a new address goes out (review fix).
  checkout_phone_code_store: [
    { by: "target", windowMs: HOUR, max: 500 },
  ],
  login_failed: [
    { by: "target", windowMs: LOGIN_THROTTLE_WINDOW_MS, max: LOGIN_FAILURES_PER_ACCOUNT },
    { by: "ip", windowMs: LOGIN_THROTTLE_WINDOW_MS, max: LOGIN_FAILURES_PER_IP, maxWithoutAddress: LOGIN_FAILURES_PER_ACCOUNT },
  ],
};
