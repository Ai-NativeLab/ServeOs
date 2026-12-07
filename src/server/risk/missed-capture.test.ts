import { describe, it, expect } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { placeOrder } from "@/server/ordering/service";
import { captureMissedOrder } from "@/server/missed-orders/capture";
import { missedOrders } from "@/server/missed-orders/schema";
import { seedProtectionStore } from "./test-helpers";

const capture = (branchId: string, productId: string, reason: Parameters<typeof captureMissedOrder>[1]["reason"]) => ({
  branchId, customerName: "Mona", phone: "01012345678", cart: [{ productId, quantity: 1, selectedOptionIds: [] }],
  reason, reasonDetail: "x", sessionId: "s-protect", ip: "10.0.0.9",
});

describe("missed orders refused by the store's protection rules (G6)", () => {
  it("are kept even when the phone already ordered today — a limit refusal means it did", async () => {
    const { t, branch, pie, order } = await seedProtectionStore("mc-ordered");
    await placeOrder(t.id, order());
    for (const reason of ["phone_limit", "blocked_phone", "phone_unconfirmed", "bot_suspected"] as const) {
      const r = await captureMissedOrder(t.id, { ...capture(branch.id, pie.id, reason), sessionId: `s-${reason}` });
      expect(r.status).toBe("captured");
    }
    const rows = await withTenant(t.id, (tx) => tx.select().from(missedOrders));
    expect(rows.map((r) => r.reason).sort()).toEqual(["blocked_phone", "bot_suspected", "phone_limit", "phone_unconfirmed"]);
  });

  it("an ordinary refusal for a phone that ordered today is still skipped, as before", async () => {
    const { t, branch, pie, order } = await seedProtectionStore("mc-ordinary");
    await placeOrder(t.id, order());
    expect(await captureMissedOrder(t.id, capture(branch.id, pie.id, "refused"))).toEqual({ status: "skipped", reason: "ordered" });
  });
});
