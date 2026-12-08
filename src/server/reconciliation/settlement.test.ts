import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { FakeGateway, GatewaySettlementUnsupportedError, type SettlementBatch } from "@/server/payments/gateway";
import { businessDayWindow } from "./business-day";
import { importSettlement, settlementLayer, type SettlementAvailability } from "./settlement";
import { settlementBatches, settlementLines } from "./schema";
import { cairo, seedOrder, seedPayment, seedRefund, seedReconTenant, type ReconSeed } from "./test-support";

const DAY = "2026-12-01";

async function layerC(s: ReconSeed, availability: SettlementAvailability = { status: "available", provider: "fake" }, day = DAY) {
  return withTenant(s.tenantId, async (tx) => settlementLayer(tx, await businessDayWindow(tx, day, s.timeZone), { availability, lagDays: 7 }));
}

/** An online card payment of `amount` through the (fake) gateway, taken on `at`. */
async function onlinePayment(s: ReconSeed, txn: string, amount: string, at = cairo("2026-11-30T12:00:00")) {
  const o = await seedOrder(s, { channel: "web", paymentMethod: "card", total: amount, placedAt: at });
  const p = await seedPayment(s, { orderId: o.id, method: "card", amount, gatewayProvider: "fake", processorTxnId: txn, createdAt: at });
  return { order: o, payment: p };
}

function batch(id: string, lines: SettlementBatch["lines"], extra: Partial<SettlementBatch> = {}): SettlementBatch {
  return { externalBatchId: id, payoutDate: DAY, currency: "EGP", lines, ...extra };
}

describe("layer (c) — external settlement", () => {
  it("worked example: a settlement line with a fee matches its tender, the fee is summed, and a re-import is a no-op", async () => {
    const s = await seedReconTenant();
    const { payment } = await onlinePayment(s, "fk-1", "100.00");
    // Paid 100.00; the gateway kept 2.75 and paid 97.25 into the bank.
    const b = batch("B-1", [{ processorTxnId: "fk-1", grossMinor: 10000, feeMinor: 275, netMinor: 9725 }], { reportedNetMinor: 9725 });

    expect(await importSettlement({ tenantId: s.tenantId, userId: s.userId }, "fake", [b])).toEqual({ imported: 1, skipped: 0 });
    expect(await importSettlement({ tenantId: s.tenantId, userId: s.userId }, "fake", [b])).toEqual({ imported: 0, skipped: 1 });

    const lines = await withTenant(s.tenantId, (tx) => tx.select().from(settlementLines));
    expect(lines).toEqual([expect.objectContaining({ matchStatus: "matched", orderPaymentId: payment.id, expectedMinor: 10000, feeMinor: 275 })]);
    const [stored] = await withTenant(s.tenantId, (tx) => tx.select().from(settlementBatches));
    expect(stored).toMatchObject({ grossMinor: 10000, feeMinor: 275, netMinor: 9725, reportedNetMinor: 9725, lineCount: 1 });
    const audit = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "settlement.imported")));
    expect(audit).toHaveLength(1);
    expect(audit[0].metadata).toMatchObject({ provider: "fake", externalBatchId: "B-1", lineCount: 1, grossMinor: 10000, feeMinor: 275, netMinor: 9725 });

    const r = await layerC(s);
    expect(r.exceptions).toEqual([]);
    expect(r.status).toBe("balanced");
    expect(r.totals).toMatchObject({ matchedLines: 1, unmatchedLines: 0, feesMinor: 275, grossMinor: 10000, netMinor: 9725 });
  });

  it("raises an amount mismatch, a line ServeOS never recorded, a fee gap and a batch whose net is not the bank credit", async () => {
    const s = await seedReconTenant();
    await onlinePayment(s, "fk-2", "100.00");
    await onlinePayment(s, "fk-3", "50.00");
    await importSettlement({ tenantId: s.tenantId, userId: null }, "fake", [batch("B-2", [
      { processorTxnId: "fk-2", grossMinor: 9000, feeMinor: 0, netMinor: 9000 },
      { processorTxnId: "fk-unknown", grossMinor: 5000, feeMinor: 100, netMinor: 4900 },
      { processorTxnId: "fk-3", grossMinor: 5000, feeMinor: 150, netMinor: 4800 },
    ], { reportedNetMinor: 18000 })]);

    const r = await layerC(s);
    const byType = Object.fromEntries(r.exceptions.map((e) => [e.type, e]));
    expect(Object.keys(byType).sort()).toEqual([
      "settlement_amount_mismatch", "settlement_batch_net_mismatch", "settlement_fee_gap", "settlement_unmatched_in_serveos",
    ]);
    expect(byType.settlement_amount_mismatch).toMatchObject({ amountMinor: -1000, expectedMinor: 10000, actualMinor: 9000 });
    expect(byType.settlement_unmatched_in_serveos).toMatchObject({ amountMinor: 5000, detail: expect.objectContaining({ processorTxnId: "fk-unknown" }) });
    // 5000 − 150 = 4850, but the line says 4800.
    expect(byType.settlement_fee_gap).toMatchObject({ amountMinor: -50, expectedMinor: 4850, actualMinor: 4800 });
    // Lines net 9000 + 4900 + 4800 = 18700; the bank got 18000.
    expect(byType.settlement_batch_net_mismatch).toMatchObject({ amountMinor: -700, expectedMinor: 18700, actualMinor: 18000 });
    expect(r.status).toBe("exceptions");
    expect(r.totals).toMatchObject({ matchedLines: 1, unmatchedLines: 2, feesMinor: 250 });
  });

  it("matches a refund line to the refund that went back through the gateway", async () => {
    const s = await seedReconTenant();
    const { order } = await onlinePayment(s, "fk-4", "100.00");
    const { payments } = await seedRefund(s, { orderId: order.id, total: "30.00", createdAt: cairo("2026-11-30T15:00:00"), payments: [{ method: "card", amount: "30.00", gatewayProvider: "fake", processorTxnId: "fk-4-r" }] });
    await importSettlement({ tenantId: s.tenantId, userId: null }, "fake", [batch("B-3", [
      { processorTxnId: "fk-4", grossMinor: 10000, feeMinor: 200, netMinor: 9800 },
      { processorTxnId: "fk-4-r", type: "refund", grossMinor: -3000, feeMinor: 0, netMinor: -3000 },
    ])]);
    const lines = await withTenant(s.tenantId, (tx) => tx.select().from(settlementLines));
    expect(lines.find((l) => l.type === "refund")).toMatchObject({ matchStatus: "matched", refundPaymentId: payments[0].id, expectedMinor: -3000 });
    expect((await layerC(s)).exceptions).toEqual([]);
  });

  it("a transaction settled twice is a duplicate line", async () => {
    const s = await seedReconTenant();
    await onlinePayment(s, "fk-5", "40.00");
    await importSettlement({ tenantId: s.tenantId, userId: null }, "fake", [
      batch("B-4", [{ processorTxnId: "fk-5", grossMinor: 4000, feeMinor: 0, netMinor: 4000 }], { payoutDate: "2026-11-30" }),
      batch("B-5", [{ processorTxnId: "fk-5", grossMinor: 4000, feeMinor: 0, netMinor: 4000 }]),
    ]);
    const r = await layerC(s);
    expect(r.exceptions.map((e) => [e.type, e.amountMinor])).toEqual([["duplicate_settlement_line", 4000]]);
  });

  it("a captured tender older than the settlement lag with no line is unsettled; a newer one is awaiting", async () => {
    const s = await seedReconTenant();
    const old = await onlinePayment(s, "fk-6", "60.00", cairo("2026-11-24T12:00:00"));
    await onlinePayment(s, "fk-7", "25.00", cairo("2026-12-01T12:00:00"));
    const r = await layerC(s);
    expect(r.exceptions).toEqual([expect.objectContaining({ type: "unsettled_tender", orderPaymentId: old.payment.id, amountMinor: -6000 })]);
    expect(r.totals.awaitingSettlement).toEqual({ count: 1, minor: 2500 });
  });

  it("a provider with no settlement report makes the layer unavailable — it never reads as balanced, and nothing is aged", async () => {
    const s = await seedReconTenant();
    await onlinePayment(s, "fk-8", "60.00", cairo("2026-11-24T12:00:00"));
    const r = await layerC(s, { status: "unavailable", provider: "paymob", reason: "settlement_unsupported" });
    expect(r.status).toBe("unavailable");
    expect(r.exceptions).toEqual([]);
    expect(r.totals.reason).toBe("settlement_unsupported");
  });

  it("with no gateway and no gateway money the layer does not apply", async () => {
    const s = await seedReconTenant();
    expect((await layerC(s, { status: "not_connected" })).status).toBe("not_applicable");
  });

  it("the fake gateway serves configured batches through fetchSettlement and otherwise refuses like Paymob", async () => {
    const range = { from: new Date(), to: new Date() };
    await expect(new FakeGateway().fetchSettlement(range)).rejects.toBeInstanceOf(GatewaySettlementUnsupportedError);
    const g = new FakeGateway({ settlement: [batch("B-9", [{ processorTxnId: "x", grossMinor: 1, feeMinor: 0, netMinor: 1 }])] });
    expect((await g.fetchSettlement(range))[0].externalBatchId).toBe("B-9");
  });

  it("refuses malformed lines and isolates settlement rows per tenant", async () => {
    const a = await seedReconTenant();
    const b = await seedReconTenant();
    await expect(importSettlement({ tenantId: a.tenantId, userId: null }, "fake", [batch("B-bad", [{ processorTxnId: "x", grossMinor: 1.5, feeMinor: 0, netMinor: 1.5 }])]))
      .rejects.toThrow(/whole minor units/);
    await importSettlement({ tenantId: a.tenantId, userId: null }, "fake", [batch("B-ok", [{ processorTxnId: "x", grossMinor: 100, feeMinor: 0, netMinor: 100 }])]);
    for (const table of [settlementBatches, settlementLines]) {
      expect((await withTenant(a.tenantId, (tx) => tx.select().from(table))).length).toBe(1);
      expect((await withTenant(b.tenantId, (tx) => tx.select().from(table))).length).toBe(0);
      expect((await db.select().from(table)).length).toBe(0);
    }
  });
});
