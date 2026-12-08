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

  // #232 review: the balance counts every tender, including part-payments at the till.
  it("counts partial till tenders in the balance", () => {
    expect(orderDepositView({ ...base, paymentStatus: "partially_paid" }, ["27.00", "9.80"])).toMatchObject({ depositPaid: true, balance: "100.00", balancePaid: false });
    expect(orderDepositView({ ...base, paymentStatus: "paid" }, ["27.00", "109.80"])).toMatchObject({ balance: "0.00", balancePaid: true });
  });

  // #232 review: never "Deposit to pay now" on an order that is cancelled or refunded.
  it("on a cancelled or refunded order says what happens to the deposit, and asks for nothing", () => {
    expect(orderDepositView({ ...base, status: "cancelled", paymentStatus: "refunded" }, ["27.00"])).toEqual({ deposit: "27.00", closedLabel: "order.depositRefunded" });
    expect(orderDepositView({ ...base, status: "cancelled", paymentStatus: "partially_paid" }, ["27.00"])).toEqual({ deposit: "27.00", closedLabel: "order.depositToBeRefunded" });
    expect(orderDepositView({ ...base, status: "rejected", paymentStatus: "partially_refunded" }, ["27.00"])).toEqual({ deposit: "27.00", closedLabel: "order.depositToBeRefunded" });
    // Nothing was ever taken: nothing to say about a deposit.
    expect(orderDepositView({ ...base, status: "cancelled", paymentStatus: "unpaid" })).toBeNull();
    expect(orderDepositView({ ...base, status: "cancelled", paymentStatus: "pending_verification" })).toBeNull();
    // Refunded after full payment: the deposit went back too.
    expect(orderDepositView({ ...base, status: "completed", paymentStatus: "refunded" }, ["27.00", "109.80"])).toEqual({ deposit: "27.00", closedLabel: "order.depositRefunded" });
  });
});
