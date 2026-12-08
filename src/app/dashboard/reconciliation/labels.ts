/** Plain-language names for what the reconciliation found (#50). Unknown types fall back to their code. */
export const EXCEPTION_LABELS: Record<string, string> = {
  underpaid: "Paid order short of its total",
  overpaid: "Tenders exceed the order total",
  paid_without_tender: "Paid order with no tender recorded",
  partial_payment_invalid: "Partly paid order does not add up",
  completed_with_balance_due: "Completed with a balance still due",
  payment_status_mismatch: "Payment status does not match the money",
  change_mismatch: "Cash handed over minus change ≠ tender",
  refund_tender_mismatch: "Refund tenders ≠ refund total",
  over_refunded: "Refunded more than was paid",
  refund_source_exceeds_paid: "Refunded more than came in that way",
  refund_due_on_cancelled: "Cancelled order still holding money",
  duplicate_client_payment_id: "Same payment recorded twice",
  duplicate_processor_txn_id: "Gateway transaction on two tenders",
  duplicate_refund_processor_txn_id: "Gateway refund recorded twice",
  orphan_gateway_payment: "Gateway payment with no tender",
  gateway_flagged_payment: "Gateway payment flagged (not applied)",
  gateway_refund_unrecorded: "Gateway refund outcome not recorded",
  cash_variance: "Drawer over / short",
  shift_not_closed: "Drawer open since before this day",
  shift_not_counted: "Drawer closed without a count",
  cash_tender_without_shift: "Cash taken in no drawer",
  outside_till_tender_in_shift: "Outside-the-till balance inside a drawer",
  unknown_shift_reference: "Names a drawer that does not exist",
  settlement_unmatched_in_serveos: "Payout line ServeOS never recorded",
  settlement_amount_mismatch: "Payout line amount ≠ tender",
  settlement_fee_gap: "Gross − fee ≠ net on a payout line",
  settlement_batch_net_mismatch: "Payout lines ≠ bank credit",
  duplicate_settlement_line: "Transaction paid out twice",
  settlement_adjustment: "Gateway adjustment to review",
  unsettled_tender: "Online payment never paid out",
};

export const LAYER_LABELS: Record<string, string> = {
  order_tender: "Orders ↔ tenders",
  cash_drawer: "Cash drawers",
  settlement: "Gateway settlement",
};

export const LAYER_STATUS_LABELS: Record<string, string> = {
  balanced: "Balanced",
  exceptions: "Exceptions",
  not_applicable: "Not applicable",
  unavailable: "Unavailable",
};
