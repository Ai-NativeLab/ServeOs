import { describe, it, expect } from "vitest";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { customerHistory, classifyOrderOutcome, historyBand, CUSTOMER_REFUSED_REASON } from "./history";
import { seedProtectionStore } from "./test-helpers";

describe("classifyOrderOutcome (the spec §6.5 vocabulary)", () => {
  it("completed is delivered; only the shopper's own refusal is refused; a store rejection or cancellation is cancelled (review fix)", () => {
    expect(classifyOrderOutcome({ status: "completed", refusedByShopper: false })).toBe("delivered");
    expect(classifyOrderOutcome({ status: "cancelled", refusedByShopper: true })).toBe("refused");
    expect(classifyOrderOutcome({ status: "rejected", refusedByShopper: false })).toBe("cancelled");
    expect(classifyOrderOutcome({ status: "cancelled", refusedByShopper: false })).toBe("cancelled");
    for (const s of ["pending", "confirmed", "preparing", "ready", "out_for_delivery"] as const) {
      expect(classifyOrderOutcome({ status: s, refusedByShopper: false })).toBe("open");
    }
  });
});

describe("historyBand", () => {
  it("is new with no decided order, then good ≥ 80 %, mixed 50–79 %, poor < 50 %", () => {
    expect(historyBand(0, 0)).toBe("new");
    expect(historyBand(9, 1)).toBe("good");
    expect(historyBand(4, 1)).toBe("good");
    expect(historyBand(3, 1)).toBe("mixed");
    expect(historyBand(1, 1)).toBe("mixed");
    expect(historyBand(1, 2)).toBe("poor");
    expect(historyBand(0, 1)).toBe("poor");
  });
});

describe("customerHistory", () => {
  it("counts this phone's past orders at this store only, by outcome, excluding the order being viewed", async () => {
    const { t, order, staff } = await seedProtectionStore("hist-a");
    const other = await seedProtectionStore("hist-b");
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) ids.push((await placeOrder(t.id, order({ customerPhone: i % 2 ? "+201012345678" : "01012345678" }))).orderId);
    await placeOrder(t.id, order({ customerPhone: "01112345678" }));
    await placeOrder(other.t.id, other.order());
    // completed x2
    for (const id of ids.slice(0, 2)) {
      for (const to of ["confirmed", "preparing", "ready", "completed"] as const) await transitionStatus(t.id, id, to, staff.id);
    }
    // rejected by the store: cancelled, not the shopper's refusal (review fix)
    await transitionStatus(t.id, ids[2], "rejected", staff.id);
    // cancelled by the store after confirmation: cancelled (review fix)
    await transitionStatus(t.id, ids[3], "confirmed", staff.id);
    await transitionStatus(t.id, ids[3], "cancelled", staff.id, "Cancelled by staff");
    // cancelled while pending: cancelled
    await transitionStatus(t.id, ids[4], "cancelled", staff.id);
    // the shopper refused it after confirmation: refused
    await transitionStatus(t.id, ids[5], "confirmed", staff.id);
    await transitionStatus(t.id, ids[5], "cancelled", staff.id, CUSTOMER_REFUSED_REASON);
    // ids[6] is the order being viewed (pending)

    const h = await customerHistory(t.id, "010 1234 5678", { excludeOrderId: ids[6] });
    expect(h).toEqual({ placed: 6, completed: 2, refused: 1, cancelled: 3, open: 0, band: "mixed" });
    expect((await customerHistory(t.id, "01012345678")).placed).toBe(7);
  });

  it("a shopper refusal recorded before the order was confirmed is a cancellation, not a refusal", async () => {
    const { t, order, staff } = await seedProtectionStore("hist-early");
    const { orderId } = await placeOrder(t.id, order());
    await transitionStatus(t.id, orderId, "cancelled", staff.id, CUSTOMER_REFUSED_REASON);
    expect(await customerHistory(t.id, "01012345678")).toMatchObject({ refused: 0, cancelled: 1, band: "new" });
  });

  it("is new for a number with no past orders", async () => {
    const { t } = await seedProtectionStore("hist-new");
    expect(await customerHistory(t.id, "01012345678")).toEqual({ placed: 0, completed: 0, refused: 0, cancelled: 0, open: 0, band: "new" });
  });

  it("ignores POS walk-in sales", async () => {
    const { t, order, staff, audit } = await seedProtectionStore("hist-pos");
    await placeOrder(t.id, order({ channel: "pos", cashierUserId: staff.id, audit }));
    expect((await customerHistory(t.id, "01012345678")).placed).toBe(0);
  });
});
