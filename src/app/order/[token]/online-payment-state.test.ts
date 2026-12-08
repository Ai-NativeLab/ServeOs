import { describe, it, expect } from "vitest";
import { onlinePaymentState } from "./online-payment-state";

describe("onlinePaymentState", () => {
  const base = { paymentMethod: "card" as const, paymentStatus: "unpaid" as const, status: "pending" as const, cancelReason: null };
  it("is null for cash and offline orders — their page is unchanged", () => {
    expect(onlinePaymentState({ ...base, paymentMethod: "cash" })).toBeNull();
    expect(onlinePaymentState({ ...base, paymentMethod: "instapay" })).toBeNull();
  });
  it("reads only the order row", () => {
    expect(onlinePaymentState(base)).toBe("awaiting");
    expect(onlinePaymentState({ ...base, paymentMethod: "wallet", paymentStatus: "paid" })).toBe("paid");
    expect(onlinePaymentState({ ...base, paymentStatus: "partially_refunded", status: "completed" })).toBe("paid");
    expect(onlinePaymentState({ ...base, status: "cancelled", cancelReason: "payment_expired" })).toBe("expired");
    expect(onlinePaymentState({ ...base, status: "cancelled", cancelReason: "cancelled_by_customer" })).toBe("closed");
  });
  // #232 review: a deposit paid online is not the order paid — the balance is still due.
  it("says the deposit is paid, not the order, while a balance is due; a closed deposit order shows no panel", () => {
    const deposit = { ...base, depositAmount: "27.00" };
    expect(onlinePaymentState({ ...deposit, paymentStatus: "partially_paid" })).toBe("deposit_paid");
    expect(onlinePaymentState({ ...deposit, paymentStatus: "paid", status: "completed" })).toBe("paid");
    expect(onlinePaymentState({ ...deposit, paymentStatus: "partially_paid", status: "cancelled", cancelReason: "out_of_stock" })).toBe("closed");
    expect(onlinePaymentState({ ...deposit, paymentStatus: "refunded", status: "cancelled", cancelReason: "out_of_stock" })).toBe("closed");
    expect(onlinePaymentState({ ...deposit, status: "cancelled", cancelReason: "payment_expired" })).toBe("expired");
  });
});
