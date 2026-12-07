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

/** G9: review submissions one client address can make per hour, and per order per day. */
export const REVIEWS_PER_IP_HOURLY = 20;
export const REVIEWS_PER_ORDER_DAILY = 30;
/** G9: back-in-stock requests per email address per day, and per client address per hour. */
export const BACK_IN_STOCK_PER_ADDRESS_DAILY = 10;
export const BACK_IN_STOCK_PER_IP_HOURLY = 20;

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
  // G9: reviews are counted per client address and per order (the target is
  // the order's status token), whether or not the review is accepted.
  review: [
    { by: "ip", windowMs: HOUR, max: REVIEWS_PER_IP_HOURLY, maxWithoutAddress: 10 },
    { by: "target", windowMs: DAY, max: REVIEWS_PER_ORDER_DAILY },
  ],
  // G9: "tell me when it's back" — the target is the email address.
  back_in_stock: [
    { by: "target", windowMs: DAY, max: BACK_IN_STOCK_PER_ADDRESS_DAILY },
    { by: "ip", windowMs: HOUR, max: BACK_IN_STOCK_PER_IP_HOURLY, maxWithoutAddress: 5 },
  ],
  login_failed: [
    { by: "target", windowMs: LOGIN_THROTTLE_WINDOW_MS, max: LOGIN_FAILURES_PER_ACCOUNT },
    { by: "ip", windowMs: LOGIN_THROTTLE_WINDOW_MS, max: LOGIN_FAILURES_PER_IP, maxWithoutAddress: LOGIN_FAILURES_PER_ACCOUNT },
  ],
};
