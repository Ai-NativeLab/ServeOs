import { describe, it, expect } from "vitest";
import { getReconciliationSummary } from "@/server/analytics/service";
import { ROLE_PERMISSIONS } from "@/server/rbac/permissions";
import { runDailyClose } from "./daily-close";
import { seedOrder, seedPayment, seedReconTenant, seedShift } from "./test-support";

describe("financial report — daily reconciliation summary (#50)", () => {
  it("reads one row per day from the day's live run, in currency units", async () => {
    const s = await seedReconTenant();
    const actor = { tenantId: s.tenantId, userId: s.userId, permissions: ROLE_PERMISSIONS.owner };
    const now = new Date();
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: s.timeZone }).format(new Date(now.getTime() - 86_400_000));
    const at = (hh: string) => new Date(`${day}T${hh}:00+02:00`);
    const shift = await seedShift(s, { openingFloat: "200.00", openedAt: at("08:00"), closedAt: at("20:00"), counted: "280.00" });
    const o = await seedOrder(s, { total: "100.00", placedAt: at("10:00") });
    await seedPayment(s, { orderId: o.id, amount: "100.00", shiftId: shift.id, createdAt: at("10:00") });

    await runDailyClose(actor, day, { gateway: null });
    // A second run supersedes the first: still one row for the day.
    await runDailyClose(actor, day, { gateway: null });
    const rows = await getReconciliationSummary(s.tenantId, 30);
    expect(rows).toEqual([{ day, expectedCash: 300, countedCash: 280, variance: -20, matchedSettlementLines: 0, unmatchedSettlementLines: 0, fees: 0 }]);
  });
});
