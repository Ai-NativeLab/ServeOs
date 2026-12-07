// Deposits and payment-method rules (#232). Design:
// docs/moai/specs/2026-12-08-deposits-payment-rules-design.md
export { getDepositPolicy, saveDepositPolicy, normalizeDepositPolicy, depositRequiredByCustomerRisk, DepositPolicyInvalidError, type DepositPolicyInput } from "./policy";
export { DepositPaymentMethodError } from "./errors";
export { depositPolicies, type DepositPolicy } from "./schema";
