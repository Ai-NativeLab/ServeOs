/** Order protection (G6, #236). Design: docs/moai/specs/2026-12-08-order-protection-design.md. */
export { blockedPhones, checkoutPhoneCodes, type BlockedPhone, type CheckoutPhoneCode } from "./schema";
export {
  getOrderProtection, setOrderProtection, DEFAULT_ORDER_PROTECTION, MAX_DAILY_LIMIT, MIN_SECONDS_RANGE, type OrderProtection,
} from "./settings";
export {
  checkoutCodeSender, phoneConfirmationState, preparePhoneConfirmation, sendPhoneCode, purgeCheckoutPhoneCodes, CONFIRMATION_VALID_MS,
  type PhoneConfirmationState, type PhoneCodeGate,
} from "./phone-confirmation";
export {
  blockPhone, unblockPhone, listBlockedPhones, findBlockedPhone, isPhoneBlocked, assertPhoneNotBlocked, BLOCK_NOTE_MAX,
} from "./blocklist";
export {
  isProtectedShopperOrder, assertShopperMayOrder, assertUnderDailyLimit, botCheckState, MAX_SUBMISSIONS_PER_CHECKOUT_TOKEN,
  type StorefrontContext, type BotCheckState,
} from "./enforce";
export {
  OrderProtectionError, OrderNotAcceptedError, OrderRetryLaterError, PhoneOrderLimitError, PhoneConfirmationRequiredError,
  PhoneCodeInvalidError, PhoneCodeLockedError, PhoneCodeRateLimitedError, PhoneCodeSendFailedError,
  CheckoutSessionExpiredError, OrderProtectionConfigError,
} from "./errors";
export {
  customerHistory, classifyOrderOutcome, historyBand, courierReturnedSql, CUSTOMER_REFUSED_REASON, type CustomerHistory, type HistoryBand, type OrderOutcome,
} from "./history";
