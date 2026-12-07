import { describe, it, expect } from "vitest";
import type { Order } from "@/server/ordering/schema";
import type { OrderPayment } from "@/server/pos/tender-schema";
import { paymentMethodCode } from "./build-document";

/**
 * Loyalty (G13, spec §5): store credit and points are TENDERS on the ETA
 * document — `GC` (Gift Card) and `P` (Points) in ETA's payment-method table —
 * never discounts, so no amount on the document moves; only the one
 * payment-method code can.
 */
const order = { total: "114.00", paymentMethod: "cash" } as Order;
const pay = (method: OrderPayment["method"], amount: string) => ({ method, amount }) as OrderPayment;

describe("ETA payment method with loyalty tenders", () => {
  it("a till sale paid mostly with store credit reports GC, with points P", () => {
    expect(paymentMethodCode(order, [pay("store_credit", "80.00"), pay("cash", "34.00")])).toBe("GC");
    expect(paymentMethodCode(order, [pay("points", "57.00"), pay("card", "57.00")])).toBe("P");
    expect(paymentMethodCode(order, [pay("points", "20.00"), pay("cash", "94.00")])).toBe("C");
  });

  it("a web order compares its balance tenders with what its own method paid", () => {
    expect(paymentMethodCode(order, [], [{ method: "store_credit", amount: "100.00" }])).toBe("GC");
    expect(paymentMethodCode(order, [], [{ method: "points", amount: "50.00" }])).toBe("C");
    // A tie goes to the order's own method, recorded first.
    expect(paymentMethodCode(order, [], [{ method: "points", amount: "57.00" }])).toBe("C");
    const wallet = { ...order, paymentMethod: "instapay" } as Order;
    expect(paymentMethodCode(wallet, [], [{ method: "points", amount: "57.00" }, { method: "store_credit", amount: "20.00" }])).toBe("P");
  });

  it("no balance tenders: exactly the old answer", () => {
    expect(paymentMethodCode(order, [])).toBe("C");
    expect(paymentMethodCode(order, [], [])).toBe("C");
    expect(paymentMethodCode({ ...order, paymentMethod: "vodafone_cash" } as Order, [])).toBe("O");
  });
});
