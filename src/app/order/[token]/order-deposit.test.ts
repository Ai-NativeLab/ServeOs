import { describe, it, expect } from "vitest";
import { orderDepositView } from "./order-deposit";

const base = { depositAmount: "27.00", total: "136.80", fulfillmentType: "pickup" as const, status: "pending" as const };

describe("orderDepositView (#232)", () => {
  it("is null for an order without a deposit, so the page is unchanged", () => {
    expect(orderDepositView({ ...base, depositAmount: null, paymentStatus: "unpaid" })).toBeNull();
  });

  it("asks for the deposit now and shows the balance due at pickup or delivery", () => {
    expect(orderDepositView({ ...base, paymentStatus: "unpaid" })).toEqual({
      deposit: "27.00", depositPaid: false, balance: "109.80", balanceLabel: "order.balanceOnPickup", balancePaid: false,
    });
    expect(orderDepositView({ ...base, fulfillmentType: "delivery", paymentStatus: "pending_verification" })?.balanceLabel).toBe("order.balanceOnDelivery");
  });

  it("marks the deposit paid once confirmed, and the balance once recorded", () => {
    expect(orderDepositView({ ...base, paymentStatus: "partially_paid" })).toMatchObject({ depositPaid: true, balancePaid: false });
    expect(orderDepositView({ ...base, paymentStatus: "paid" })).toMatchObject({ depositPaid: true, balancePaid: true });
  });
});
