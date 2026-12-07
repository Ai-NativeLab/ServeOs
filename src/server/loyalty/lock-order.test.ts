import { describe, it, expect } from "vitest";
import { withTenant } from "@/db/with-tenant";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeCartTotals } from "@/lib/order-totals";
import { DEFAULT_LOYALTY_RULES } from "@/lib/loyalty";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { recordSale } from "@/server/pos/record-sale";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { updateLoyaltyProgram } from "./program";
import { adjustLoyaltyBalance } from "./service";
import { claimLoyalty, releaseStaleLoyaltyClaims } from "./claims";
import { loyaltyClaims } from "./schema";

/**
 * Review #9: one lock order on every path — order row, then the tenant lock,
 * then the wallet — including the paths that only touch holds. A replay
 * redeeming a hold while the sweep lapses it must neither deadlock nor leave
 * the hold both released and redeemed.
 */
const PHONE = "01012345678";

describe("a hold redeemed by a replay while the sweep lapses it", () => {
  it("ends either redeemed or released, never both, and never deadlocks", async () => {
    const s = await seedPosContext("owner");
    await openShiftForCtx(s.ctx);
    const actor = { tenantId: s.tenantId, actorUserId: s.ctx.cashierUserId, permissions: ROLE_PERMISSIONS.owner };
    await updateLoyaltyProgram(actor, { ...DEFAULT_LOYALTY_RULES, creditEnabled: true, pointsEnabled: true });
    await adjustLoyaltyBalance(actor, { phone: PHONE, currency: "credit", amount: 500, reason: "x" });
    const total = computeCartTotals(await getCheckoutPricing(s.tenantId), [{ unitPrice: 100, quantity: 1 }], 0).total;
    const cash = Math.round((total - 10) * 100) / 100;
    for (let i = 0; i < 6; i++) {
      const claim = await claimLoyalty(s.ctx, { phone: PHONE, credit: 10, points: 0, ticketTotal: total, nameConfirmed: true });
      const results = await Promise.allSettled([
        releaseStaleLoyaltyClaims(new Date(Date.now() + 25 * 3_600_000)),
        recordSale(s.ctx, {
          clientOrderId: `race-${i}`, lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }], expectedTotal: total,
          payments: [{ clientPaymentId: "p1", method: "store_credit", amount: 10 }, { clientPaymentId: "p2", method: "cash", amount: cash, tenderedAmount: cash }],
          loyalty: { phone: PHONE, claimId: claim.claimId },
          replay: { occurredAt: new Date(), lineSnapshots: [{ productId: s.productId, productNameEn: "M", productNameAr: "م", unitPrice: 100, quantity: 1, lineTotal: 100 }] },
        }),
      ]);
      expect(results.map((r) => (r.status === "rejected" ? String((r.reason as Error).message) : "ok"))).toEqual(["ok", "ok"]);
    }
    const holds = await withTenant(s.tenantId, (tx) => tx.select().from(loyaltyClaims));
    expect(holds.filter((h) => h.redeemedAt && h.releasedAt)).toEqual([]);
  });
});
