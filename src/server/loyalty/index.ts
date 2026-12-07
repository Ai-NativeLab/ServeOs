/**
 * Loyalty points and store credit (G13, #251). Spec:
 * docs/moai/specs/2026-12-08-loyalty-store-credit-design.md
 */
export * from "./errors";
export {
  getLoyaltyRules, getLoyaltyRulesTx, updateLoyaltyProgram, isProgrammeOn, type LoyaltyActor,
} from "./program";
export {
  walletKey, walletBalance, orderLoyaltyTx, type WalletBalance, type LoyaltyCtx, type OrderLoyalty,
} from "./ledger";
export {
  getCustomerLoyalty, getPhoneBalance, earnForOrderTx, sweepLoyaltyExpiry, type EarnOrder, redeemForWebOrderTx, releaseOrderLoyaltyTx, settleRefundLoyaltyTx,
  previewRefundLoyalty, adjustLoyaltyBalance, listWallets, getWalletLedger, getOrderLoyalty, getLoyaltyReport, type LoyaltyReport,
  type CustomerLoyalty, type WebLoyaltyRequest, type RefundLoyaltyInput, type AdjustInput, type WalletRow,
} from "./service";
export { lookupForTill, claimLoyalty, releaseLoyaltyClaim, releaseStaleLoyaltyClaims, type TillLookup, type ClaimResult } from "./claims";
export type { LoyaltyProgram, LoyaltyWallet, LoyaltyLedgerEntry, LoyaltyClaim, LoyaltyCurrency } from "./schema";
