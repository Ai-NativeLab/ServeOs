import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { reconciliationRuns, reconciliationExceptions } from "./schema";
import { businessDayWindow, localDate, previousDate } from "./business-day";
import { formatMinor, toMinor } from "./minor";
import { seedReconTenant } from "./test-support";

async function insertRun(tenantId: string, status: "open" | "closed" = "open") {
  return withTenant(tenantId, async (tx) => {
    const [run] = await tx.insert(reconciliationRuns).values({
      tenantId, businessDate: "2026-12-01", timezone: "Africa/Cairo",
      windowStart: new Date("2026-11-30T22:00:00Z"), windowEnd: new Date("2026-12-01T22:00:00Z"),
      status, layerStatus: { order_tender: "balanced", cash_drawer: "balanced", settlement: "not_applicable" }, totals: {},
    }).returning();
    const [ex] = await tx.insert(reconciliationExceptions).values({
      tenantId, runId: run.id, layer: "order_tender", type: "underpaid", fingerprint: "f1", amountMinor: -2000,
    }).returning();
    return { run, ex };
  });
}

/** The Postgres message under drizzle's "Failed query" wrapper. */
async function dbError(p: Promise<unknown>): Promise<string> {
  try { await p; } catch (e) {
    const err = e as { message?: string; cause?: { message?: string } };
    return `${err.message ?? ""} ${err.cause?.message ?? ""}`;
  }
  return "no error";
}

describe("reconciliation tables", () => {
  it("isolates runs and exceptions per tenant and fails closed without app.tenant_id", async () => {
    const a = await seedReconTenant();
    const b = await seedReconTenant();
    await insertRun(a.tenantId);
    for (const table of [reconciliationRuns, reconciliationExceptions]) {
      expect((await withTenant(a.tenantId, (tx) => tx.select().from(table))).length).toBe(1);
      expect((await withTenant(b.tenantId, (tx) => tx.select().from(table))).length).toBe(0);
      expect((await db.select().from(table)).length).toBe(0);
    }
    await expect(insertRun(a.tenantId).then(() => withTenant(b.tenantId, (tx) => tx.insert(reconciliationRuns).values({
      tenantId: a.tenantId, businessDate: "2026-12-02", timezone: "Africa/Cairo", windowStart: new Date(), windowEnd: new Date(),
      layerStatus: { order_tender: "balanced", cash_drawer: "balanced", settlement: "balanced" }, totals: {},
    })))).rejects.toThrow();
  });

  it("refuses any change to a closed run or to its exceptions (trigger), and allows one open run per day", async () => {
    const s = await seedReconTenant();
    const { run, ex } = await insertRun(s.tenantId, "closed");
    expect(await dbError(withTenant(s.tenantId, (tx) => tx.update(reconciliationRuns).set({ varianceMinor: 0 }).where(eq(reconciliationRuns.id, run.id)))))
      .toMatch(/closed and cannot change/);
    expect(await dbError(withTenant(s.tenantId, (tx) => tx.update(reconciliationExceptions).set({ resolutionNote: "x" }).where(eq(reconciliationExceptions.id, ex.id)))))
      .toMatch(/closed run and cannot change/);
    // A second closed daily close for the same day is refused by the partial unique index.
    await expect(insertRun(s.tenantId, "closed")).rejects.toThrow();
    await insertRun(s.tenantId, "open");
    await expect(insertRun(s.tenantId, "open")).rejects.toThrow();
  });
});

describe("minor units", () => {
  it("converts stored numeric strings exactly, signed, without floats", () => {
    expect(toMinor("0.29")).toBe(29);
    expect(toMinor("136.80")).toBe(13680);
    expect(toMinor("-20.00")).toBe(-2000);
    expect(toMinor("5")).toBe(500);
    expect(toMinor("1.005")).toBe(101);
    expect(toMinor(null)).toBe(0);
    expect(() => toMinor("NaN")).toThrow();
    expect(formatMinor(-2000)).toBe("-20.00");
    expect(formatMinor(10980)).toBe("109.80");
  });
});

describe("business day", () => {
  it("is local midnight to local midnight, 23 hours on a spring-forward day", async () => {
    const s = await seedReconTenant();
    const cairo = await withTenant(s.tenantId, (tx) => businessDayWindow(tx, "2026-12-01", "Africa/Cairo"));
    expect(cairo.start.toISOString()).toBe("2026-11-30T22:00:00.000Z");
    expect(cairo.end.toISOString()).toBe("2026-12-01T22:00:00.000Z");
    const london = await withTenant(s.tenantId, (tx) => businessDayWindow(tx, "2026-03-29", "Europe/London"));
    expect((london.end.getTime() - london.start.getTime()) / 3600_000).toBe(23);
    expect(localDate(new Date("2026-12-01T22:30:00Z"), "Africa/Cairo")).toBe("2026-12-02");
    expect(previousDate("2026-03-01")).toBe("2026-02-28");
  });
});
