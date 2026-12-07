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
});
