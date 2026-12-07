/** Order protection (G6, #236). Design: docs/moai/specs/2026-12-08-order-protection-design.md. */
export { blockedPhones, type BlockedPhone } from "./schema";
export {
  blockPhone, unblockPhone, listBlockedPhones, findBlockedPhone, isPhoneBlocked, BLOCK_NOTE_MAX,
} from "./blocklist";
export { isProtectedShopperOrder, assertShopperMayOrder, type StorefrontContext } from "./enforce";
export {
  OrderProtectionError, OrderNotAcceptedError, PhoneOrderLimitError, PhoneConfirmationRequiredError,
  PhoneCodeInvalidError, PhoneCodeLockedError, PhoneCodeRateLimitedError, PhoneCodeSendFailedError,
  CheckoutSessionExpiredError, OrderProtectionConfigError,
} from "./errors";
