// Deposits and payment-method rules (#232). Design:
// docs/moai/specs/2026-12-08-deposits-payment-rules-design.md
export { getDepositPolicy, saveDepositPolicy, normalizeDepositPolicy, depositRequiredByCustomerRisk, DepositPolicyInvalidError, type DepositPolicyInput } from "./policy";
export { getOrderBalance, recordBalancePayment, cashToCollect, fileReceiptAfterFullPayment, listCollectedOutsideTill, orderBalances, type RecordBalanceInput, type OutsideTillRow } from "./balance";
export { DepositPaymentMethodError, BalanceDueError, BalanceNotRecordableError, DepositNotCancellableError } from "./errors";
export { refundableBySource, flagDepositRefundDue, depositRefundSplit } from "./refund-sources";
export { listPaymentMethodRules, checkoutPaymentMethodRules, getPaymentMethodRule, savePaymentMethodRule, removePaymentMethodRule, normalizeMethodRule, PaymentMethodRuleInvalidError, PaymentFeeBlockedByFiscalError, type StoredMethodRule } from "./method-rules";
export { depositPolicies, paymentMethodRules, type DepositPolicy } from "./schema";
