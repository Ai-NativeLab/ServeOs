import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { setVatEnabled } from "@/server/tenancy/settings";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { recordSale } from "@/server/pos/record-sale";
import { zatcaEgsUnits } from "./schema";
import { getZatcaSaleInvoice, listZatcaAttention, listZatcaSubmissions, zatcaUnreportedSummary } from "./read-model";
import { drainZatcaSubmissions } from "./zatca-worker";
import { ZatcaFiscalProvider } from "./provider";
import { ringSale, seedSaudiPos } from "./test-support/saudi-tenant";

describe("getZatcaSaleInvoice — what a receipt or order page may say about the tax invoice", () => {
  it("returns the issued invoice with everything a simplified tax invoice must show", async () => {
    const pos = await seedSaudiPos();
    const sale = await ringSale(pos);
    const invoice = await getZatcaSaleInvoice(pos.tenantId, sale.orderId);
    expect(invoice).toMatchObject({
      state: "issued",
      invoiceNumber: String(sale.orderNumber),
      seller: {
        nameAr: "مطعم الاختبار", nameEn: "Test Diner", vatNumber: "399999999900003",
        address: { street: "الأمير سلطان", buildingNumber: "2322", district: "المربع", city: "الرياض", postalCode: "23333" },
      },
    });
    expect(invoice!.qrPayload).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(invoice!.issuedAt).toBeInstanceOf(Date);
  });

  it("says pending while the invoice is waiting to be issued", async () => {
    const pos = await seedSaudiPos();
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaEgsUnits).set({ status: "suspended" }));
    const sale = await ringSale(pos);
    expect(await getZatcaSaleInvoice(pos.tenantId, sale.orderId))
      .toMatchObject({ state: "pending", invoiceNumber: null, qrPayload: null });
  });

  it("says not issued when the invoice could not be issued", async () => {
    const pos = await seedSaudiPos();
    await setVatEnabled(pos.tenantId, false);
    const sale = await ringSale(pos);
    expect(await getZatcaSaleInvoice(pos.tenantId, sale.orderId)).toMatchObject({ state: "not_issued", qrPayload: null });
  });

  it("never carries the internal cause, error text or ZATCA's response to a customer-facing surface", async () => {
    const pos = await seedSaudiPos();
    await setVatEnabled(pos.tenantId, false);
    const sale = await ringSale(pos);
    const invoice = await getZatcaSaleInvoice(pos.tenantId, sale.orderId);
    expect(Object.keys(invoice!).sort()).toEqual(["invoiceNumber", "issuedAt", "qrPayload", "seller", "state"]);
  });

  it("is null for a tenant that does not issue ZATCA invoices", async () => {
    const eg = await seedPosContext("owner");
    await openShiftForCtx(eg.ctx);
    const sale = await recordSale(eg.ctx, {
      clientOrderId: "rm-eg", lines: [{ productId: eg.productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: eg.total, payments: [{ clientPaymentId: "rm-eg-p", method: "cash", amount: eg.total, tenderedAmount: eg.total }],
    });
    expect(await getZatcaSaleInvoice(eg.tenantId, sale.orderId)).toBeNull();
    const notActive = await seedSaudiPos({ activation: "pending" });
    const quiet = await ringSale(notActive);
    expect(await getZatcaSaleInvoice(notActive.tenantId, quiet.orderId)).toBeNull();
  });
});

describe("listZatcaAttention — the owner's list of orders whose tax invoice needs something", () => {
  it("lists orders whose invoice is waiting or could not be issued, with the order number and the cause", async () => {
    const pos = await seedSaudiPos();
    const fine = await ringSale(pos);
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaEgsUnits).set({ status: "suspended" }).where(eq(zatcaEgsUnits.id, pos.unitId)));
    const waiting = await ringSale(pos);
    const list = await listZatcaAttention(pos.tenantId);
    expect(list.map((entry) => [entry.orderNumber, entry.status, entry.problemCode, entry.issued])).toEqual([
      [Number(waiting.orderNumber), "pending", "zatca-unit-not-active", false],
    ]);
    expect(list[0].ownerMessage).toMatch(/device/i);
    expect(list.some((entry) => entry.orderNumber === Number(fine.orderNumber))).toBe(false);
  });
});

describe("listZatcaSubmissions — the owner's table", () => {
  it("shows each document with its state, what ZATCA said, and what the owner can do about it", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    await ringSale(pos);
    await ringSale(pos);
    const answers = [
      { status: 200, body: { reportingStatus: "REPORTED" } },
      { status: 400, body: { validationResults: { errorMessages: [{ code: "BR-KSA-37", message: "building number" }] } } },
      { status: 401, body: {} },
    ];
    const provider = new ZatcaFiscalProvider({
      reportInvoice: async () => answers.shift()!, clearInvoice: async () => answers.shift()!,
    });
    await drainZatcaSubmissions({ provider, reconcile: false });
    const rows = (await listZatcaSubmissions(pos.tenantId)).sort((a, b) => a.icv! - b.icv!);
    expect(rows.map((row) => [row.icv, row.status, row.action, row.issued])).toEqual([
      [1, "reported", null, true], [2, "rejected", "correct", true], [3, "pending", "requeue", true],
    ]);
    expect(rows[1].zatcaMessages).toEqual(["BR-KSA-37: building number"]);
    expect(rows[2].ownerMessage).toMatch(/certificate/i);
    expect(rows[0].ownerMessage).toBeNull();
    expect(rows.every((row) => typeof row.orderNumber === "number")).toBe(true);
  });

  it("flags a document issued more than 20 hours ago that ZATCA has not accepted", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    const later = new Date(Date.now() + 21 * 60 * 60 * 1000);
    expect((await listZatcaSubmissions(pos.tenantId))[0].lateRisk).toBe(false);
    expect((await listZatcaSubmissions(pos.tenantId, { now: later }))[0].lateRisk).toBe(true);
    expect(await zatcaUnreportedSummary(pos.tenantId)).toMatchObject({ count: 1 });
    expect((await zatcaUnreportedSummary(pos.tenantId)).oldestIssuedAt).toBeInstanceOf(Date);
  });
});
