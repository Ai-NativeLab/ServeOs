/**
 * Lifetimes and request limits for customer account recovery and verification
 * (R7). One place, so the numbers a customer is told in an email are the
 * numbers the server enforces.
 */

/** A reset link is the keys to the account: short-lived. */
export const PASSWORD_RESET_TTL_MS = 60 * 60_000;
/** A verification link only confirms a mailbox, and people open mail late. */
export const EMAIL_VERIFICATION_TTL_MS = 24 * 60 * 60_000;

/** The window every hourly limit below counts over. */
export const RATE_WINDOW_MS = 60 * 60_000;

/** Reset emails one account can be sent per hour — bounds mailbox flooding. */
export const RESET_PER_CUSTOMER_HOURLY = 3;
/** Reset emails one client address can cause per hour, across all accounts.
 *  Requests with no address share a single allowance rather than being exempt. */
export const RESET_PER_IP_HOURLY = 10;
/** Verification emails one account can be sent per hour (the one sent at
 *  registration counts). */
export const VERIFICATION_PER_CUSTOMER_HOURLY = 4;

/** Phone codes one account can be sent per hour, and the pause between two. */
export const OTP_PER_CUSTOMER_HOURLY = 5;
export const OTP_RESEND_COOLDOWN_MS = 60_000;
