import { describe, it, expect } from "vitest";
import { getCheckoutPricing } from "@/server/tenancy/settings";
import { computeCartTotals } from "@/lib/order-totals";
import { DEFAULT_LOYALTY_RULES } from "@/lib/loyalty";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { ingestEvents, type SyncEvent } from "@/server/pos/sync-ingest";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { updateLoyaltyProgram } from "./program";
import { adjustLoyaltyBalance, getPhoneBalance } from "./service";
import { claimLoyalty } from "./claims";

const PHONE = "01012345678";

describe("an offline till sale replays with its loyalty block (G13)", () => {
  it("earns on replay, and a claimed balance is redeemed through the sync path", async () => {
    const { ctx, tenantId, productId } = await seedPosContext("owner");
    const shift = await openShiftForCtx(ctx);
    const actor = { tenantId, actorUserId: ctx.cashierUserId, permissions: ROLE_PERMISSIONS.owner };
    await updateLoyaltyProgram(actor, { ...DEFAULT_LOYALTY_RULES, creditEnabled: true, pointsEnabled: true });
    await adjustLoyaltyBalance(actor, { phone: PHONE, currency: "credit", amount: 30, reason: "x" });
    const total = computeCartTotals(await getCheckoutPricing(tenantId), [{ unitPrice: 100, quantity: 1 }], 0).total;
    const claim = await claimLoyalty(ctx, { phone: PHONE, credit: 30, points: 0, ticketTotal: total, nameConfirmed: true });
    const cash = Math.round((total - 30) * 100) / 100;
    const event = {
      eventId: crypto.randomUUID(), deviceId: ctx.deviceId, seq: 1, type: "sale.recorded",
      occurredAt: new Date(Date.now() - 60_000).toISOString(), actorUserId: ctx.cashierUserId,
      payload: {
        shiftId: shift.id, clientOrderId: "loyal-1",
        lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
        lineSnapshots: [{ productId, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity: 1, lineTotal: 100 }],
        expectedTotal: total,
        payments: [{ clientPaymentId: "p1", method: "store_credit", amount: 30 }, { clientPaymentId: "p2", method: "cash", amount: cash, tenderedAmount: cash }],
        loyalty: { phone: PHONE, claimId: claim.claimId },
      },
    } as SyncEvent;
    const [res] = await ingestEvents({ deviceId: ctx.deviceId, tenantId, branchId: ctx.branchId, createdByUserId: ctx.cashierUserId }, [event]);
    expect(res.status).toBe("applied");
    const bal = (await getPhoneBalance(tenantId, PHONE))!.balance;
    expect(bal.creditMinor).toBe(0);
    expect(bal.points).toBe(Math.floor(cash / 10));
  });

  it("a malformed loyalty block is dropped, never a refusal", async () => {
    const { ctx, tenantId, productId } = await seedPosContext("owner");
    const shift = await openShiftForCtx(ctx);
    const total = computeCartTotals(await getCheckoutPricing(tenantId), [{ unitPrice: 100, quantity: 1 }], 0).total;
    const event = {
      eventId: crypto.randomUUID(), deviceId: ctx.deviceId, seq: 1, type: "sale.recorded",
      occurredAt: new Date().toISOString(), actorUserId: ctx.cashierUserId,
      payload: {
        shiftId: shift.id, clientOrderId: "loyal-2",
        lines: [{ productId, quantity: 1, selectedOptionIds: [] }],
        lineSnapshots: [{ productId, productNameEn: "Margherita", productNameAr: "م", unitPrice: 100, quantity: 1, lineTotal: 100 }],
        expectedTotal: total,
        payments: [{ clientPaymentId: "p1", method: "cash", amount: total, tenderedAmount: total }],
        loyalty: { phone: 12345, claimId: "not-a-uuid" },
      },
    } as unknown as SyncEvent;
    const [res] = await ingestEvents({ deviceId: ctx.deviceId, tenantId, branchId: ctx.branchId, createdByUserId: ctx.cashierUserId }, [event]);
    expect(res.status).toBe("applied");
  });
});
