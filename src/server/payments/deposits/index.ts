// Deposits and payment-method rules (#232). Design:
// docs/moai/specs/2026-12-08-deposits-payment-rules-design.md
export { getDepositPolicy, saveDepositPolicy, normalizeDepositPolicy, depositRequiredByCustomerRisk, DepositPolicyInvalidError, type DepositPolicyInput } from "./policy";
export { getOrderBalance, recordBalancePayment, cashToCollect, fileReceiptAfterFullPayment, type RecordBalanceInput } from "./balance";
export { DepositPaymentMethodError, BalanceDueError, BalanceNotRecordableError, DepositNotCancellableError } from "./errors";
export { refundableBySource, flagDepositRefundDue, depositRefundSplit } from "./refund-sources";
export { depositPolicies, type DepositPolicy } from "./schema";
