/**
 * Storefront customers: accounts and sessions, account recovery and
 * verification, and the merchant's customer directory.
 */
export {
  customers, customerSessions, customerTokens, customerOtpCodes,
  type Customer, type CustomerSession,
} from "./schema";
export {
  CustomerAuthError,
  registerCustomer, authenticateCustomer,
  createCustomerSession, validateCustomerSession, invalidateCustomerSession,
  listCustomerOrders, listCustomers,
  setTradeApproval, setCustomerStatus, updateCustomerProfile,
} from "./service";
export {
  requestPasswordReset, resetPasswordWithToken, isPasswordResetTokenUsable, MIN_PASSWORD_LENGTH,
  type PasswordResetResult,
} from "./password-reset";
export {
  sendEmailVerification, verifyEmailWithToken, isEmailVerificationTokenUsable,
  type SendVerificationResult, type VerifyEmailResult,
} from "./email-verification";
export {
  startPhoneVerification, confirmPhoneVerification, hasLivePhoneCode, resolveOtpProvider,
  type StartPhoneVerificationResult, type ConfirmPhoneVerificationResult,
} from "./phone-verification";
export {
  listCustomerDirectory, getRegisteredCustomerDetail, getGuestCustomerDetail,
  DIRECTORY_PAGE_SIZE, DETAIL_ORDER_LIMIT,
  type DirectoryEntry, type DirectoryPage, type CustomerProfile, type CustomerOrderSummary,
  type CustomerTotals, type RegisteredCustomerDetail, type GuestCustomerDetail,
} from "./directory";
export { PASSWORD_RESET_TTL_MS, EMAIL_VERIFICATION_TTL_MS } from "./limits";
