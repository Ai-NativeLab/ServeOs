import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { setVatEnabled } from "@/server/tenancy/settings";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { recordSale } from "@/server/pos/record-sale";
import { zatcaEgsUnits } from "./schema";
import QRCode from "qrcode";
import {
  getZatcaSaleFiscal, getZatcaSaleInvoice, listZatcaAttention, listZatcaSubmissions, zatcaTillState, zatcaUnreportedSummary,
} from "./read-model";
import { updateProduct } from "@/server/catalog/service";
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
    expect(Object.keys(invoice!).sort()).toEqual(["invoiceNumber", "issuedAt", "payable", "qrPayload", "seller", "state"]);
  });

  it("is null for an order the tenant does not have", async () => {
    const mine = await seedSaudiPos();
    const theirs = await seedSaudiPos();
    const sale = await ringSale(theirs);
    expect(await getZatcaSaleInvoice(mine.tenantId, sale.orderId)).toBeNull();
    expect(await getZatcaSaleInvoice(theirs.tenantId, sale.orderId)).not.toBeNull();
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

describe("getZatcaSaleFiscal — the block as the till and the order page receive it", () => {
  it("carries the QR as an image of exactly the stored payload, and reads as a printable receipt to an older till", async () => {
    const pos = await seedSaudiPos();
    const sale = await ringSale(pos);
    const fiscal = await getZatcaSaleFiscal(pos.tenantId, sale.orderId);
    expect(fiscal).toMatchObject({
      docType: "e_receipt", status: "accepted", etaUuid: null, etaLongId: null,
      zatca: { state: "issued", invoiceNumber: String(sale.orderNumber), seller: { vatNumber: "399999999900003" } },
    });
    // The figures are the signed invoice's own: 100.00 + 15% VAT.
    expect(fiscal!.zatca.totals).toEqual({
      totalExclVat: "100.00", vatTotal: "15.00", totalWithVat: "115.00", rounding: "0.00", payable: "115.00",
    });
    expect(fiscal!.qrImageDataUrl).toBe(await QRCode.toDataURL(fiscal!.qrPayload!));
    expect(fiscal!.qrImageDataUrl!.startsWith("data:image/png;base64,")).toBe(true);
    expect(new Date(fiscal!.zatca.issuedAt!).getTime()).not.toBeNaN();
  });

  it("has no QR while pending or when the invoice could not be issued", async () => {
    const pos = await seedSaudiPos();
    await setVatEnabled(pos.tenantId, false);
    const sale = await ringSale(pos);
    expect(await getZatcaSaleFiscal(pos.tenantId, sale.orderId))
      .toMatchObject({ status: "failed", qrPayload: null, qrImageDataUrl: null, zatca: { state: "not_issued", totals: null } });
  });

  it("is null for a tenant that does not issue ZATCA invoices", async () => {
    const quiet = await seedSaudiPos({ activation: "pending" });
    const sale = await ringSale(quiet);
    expect(await getZatcaSaleFiscal(quiet.tenantId, sale.orderId)).toBeNull();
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

describe("zatcaTillState — what the till is told with its catalog", () => {
  it("is off for a tenant that does not issue ZATCA invoices", async () => {
    const eg = await seedPosContext("owner");
    expect(await zatcaTillState(eg.tenantId)).toBe("off");
    expect(await zatcaTillState((await seedSaudiPos({ activation: "pending" })).tenantId)).toBe("off");
  });

  it("is issuing while the default device can sign, and paused when it cannot", async () => {
    const pos = await seedSaudiPos();
    expect(await zatcaTillState(pos.tenantId)).toBe("issuing");
    await withTenant(pos.tenantId, (tx) => tx.update(zatcaEgsUnits).set({ status: "suspended" }));
    expect(await zatcaTillState(pos.tenantId)).toBe("paused");
  });
});

describe("what the owner's table shows as technical detail", () => {
  it("never names a server setting — the name stays in the logs", async () => {
    const pos = await seedSaudiPos();
    await ringSale(pos);
    delete process.env.ZATCA_KEK_TEST;
    const provider = new ZatcaFiscalProvider({ reportInvoice: async () => ({ status: 200, body: {} }), clearInvoice: async () => ({ status: 200, body: {} }) });
    await drainZatcaSubmissions({ provider, reconcile: false });
    const [row] = await listZatcaSubmissions(pos.tenantId);
    expect(row.problemCode).toBe("zatca-kek-missing");
    expect(`${row.lastError} ${row.ownerMessage}`).not.toMatch(/ZATCA_|KEK_TEST|env key/);
    const [entry] = await listZatcaAttention(pos.tenantId);
    expect(`${entry.lastError} ${entry.ownerMessage}`).not.toMatch(/ZATCA_|KEK_TEST|env key/);
  });
});

describe("the invoice's figures beside what was paid", () => {
  it("states the rounding amount and the amount payable when they differ from the total with VAT", async () => {
    const pos = await seedSaudiPos();
    await updateProduct(pos.tenantId, pos.productId, { basePrice: "1.5" });
    const sale = await recordSale(pos.ctx, {
      clientOrderId: "rm-older-till", lines: [{ productId: pos.productId, quantity: 1, selectedOptionIds: [] }],
      expectedTotal: 1.72, payments: [{ clientPaymentId: "rm-older-till-p", method: "cash", amount: 1.72, tenderedAmount: 1.72 }],
      replay: { occurredAt: new Date(Date.now() - 60_000), lineSnapshots: [{ productId: pos.productId, productNameEn: "Margherita", productNameAr: "مارجريتا", unitPrice: 1.5, quantity: 1, lineTotal: 1.5 }] },
    });
    expect((await getZatcaSaleFiscal(pos.tenantId, sale.orderId))!.zatca.totals).toEqual({
      totalExclVat: "1.50", vatTotal: "0.23", totalWithVat: "1.73", rounding: "-0.01", payable: "1.72",
    });
  });

  it("has a zero rounding amount for an ordinary sale", async () => {
    const pos = await seedSaudiPos();
    const sale = await ringSale(pos);
    expect((await getZatcaSaleFiscal(pos.tenantId, sale.orderId))!.zatca.totals).toMatchObject({ rounding: "0.00", payable: "115.00" });
  });
});
