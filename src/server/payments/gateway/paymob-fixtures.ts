/**
 * Test fixtures for Paymob callbacks. The field values are the ones Paymob's own
 * HMAC page uses for its worked example
 * (developers.paymob.com/paymob-docs/webhook-callbacks-and-hmac/hmac/hmac-transaction-callback),
 * so `PAYMOB_DOC_HMAC_STRING` below is copied verbatim from that page — the
 * test that compares against it proves our field order and value rendering
 * match the documentation, not just our own reading of it.
 */
export const PAYMOB_DOC_HMAC_STRING =
  "1000002024-06-13T11:33:44.592345EGPfalsefalse1920364654097558truefalsefalsefalsetruefalse217503754302852false2346MasterCardcardtrue";

export type PaymobObj = Record<string, unknown> & {
  id: number;
  amount_cents: number;
  order: Record<string, unknown> & { id: number };
};

export function paymobDocCallbackObj(overrides: Partial<PaymobObj> = {}): PaymobObj {
  return {
    id: 192036465,
    pending: false,
    amount_cents: 100000,
    success: true,
    is_auth: false,
    is_capture: false,
    is_standalone_payment: true,
    is_voided: false,
    is_refunded: false,
    is_3d_secure: true,
    integration_id: 4097558,
    profile_id: 164295,
    has_parent_transaction: false,
    order: { id: 217503754, merchant_order_id: "ref-1", merchant: { id: 164295 } },
    created_at: "2024-06-13T11:33:44.592345",
    currency: "EGP",
    is_live: false,
    owner: 302852,
    error_occured: false,
    merchant_commission: 0,
    source_data: { pan: "2346", type: "card", sub_type: "MasterCard" },
    ...overrides,
  };
}
