import { describe, it, expect } from "vitest";
import React from "react";
import { renderToString } from "react-dom/server";
import { placeOrder, getOrder } from "@/server/ordering/service";
import { addOrderNote } from "@/server/ordering/notes";
import { createDeliveryArea } from "@/server/branches/service";
import { seedOrderingTenant } from "@/server/ordering/test-helpers";
import { buildPrintModel, type PrintFiscal } from "./print-model";
import { InvoiceDocument, PackingSlipDocument } from "./PrintDocuments";

const SELLER = { name: "Roma Kitchen", branchName: "Main", branchAddress: "5 Nile St", branchPhone: "0221234567", currency: "EGP", timezone: "Africa/Cairo" };

async function seedDeliveryOrder(slug: string) {
  const f = await seedOrderingTenant(slug);
  const area = await createDeliveryArea(f.tenantId, f.branchId, { nameEn: "Maadi", nameAr: "المعادي", deliveryFee: "25", minOrderAmount: "0" });
  const placed = await placeOrder(f.tenantId, {
    branchId: f.branchId, fulfillmentType: "delivery", areaId: area.id, addressText: "12 Road 9",
    customerName: "Amira Said", customerPhone: "01012345678", notes: "ring twice",
    lines: [{ productId: f.productId, quantity: 3, selectedOptionIds: [] }],
  });
  await addOrderNote(f.tenantId, placed.orderId, { body: "STAFF-ONLY-MARKER customer is rude" }, { actorUserId: f.userId });
  return { f, order: await getOrder(f.tenantId, placed.orderId) };
}

const html = (el: React.ReactElement) => renderToString(el);

describe("printed invoice", () => {
  it("shows seller, customer, lines and every total, in English", async () => {
    const { order } = await seedDeliveryOrder("print-inv-en");
    const out = html(React.createElement(InvoiceDocument, { model: buildPrintModel(order, SELLER, null, "en") }));
    expect(out).toContain('dir="ltr"');
    expect(out).toContain('lang="en"');
    for (const text of ["Invoice", "Roma Kitchen", "5 Nile St", `#${order.orderNumber}`, "Amira Said", "01012345678",
      "Pizza", "300.00", "42.00", "25.00", "367.00", "EGP", "Maadi", "12 Road 9", "Cash", "Unpaid"]) {
      expect(out, text).toContain(text);
    }
  });

  it("is right-to-left Arabic when the store's language is Arabic", async () => {
    const { order } = await seedDeliveryOrder("print-inv-ar");
    const out = html(React.createElement(InvoiceDocument, { model: buildPrintModel(order, SELLER, null, "ar") }));
    expect(out).toContain('dir="rtl"');
    expect(out).toContain('lang="ar"');
    for (const text of ["فاتورة", "بيتزا", "الإجمالي", "ضريبة القيمة المضافة", "367.00"]) expect(out, text).toContain(text);
    expect(out).not.toContain("Pizza");
  });

  it("carries the fiscal QR and identifiers when the order has a fiscal document, and nothing fiscal when it has none", async () => {
    const { order } = await seedDeliveryOrder("print-inv-fiscal");
    const fiscal: PrintFiscal = {
      docType: "e_receipt", status: "accepted", etaUuid: "UUID-ABC-123", etaLongId: "LONG-ID-789",
      qrImageDataUrl: "data:image/png;base64,QRDATA",
    };
    const withDoc = html(React.createElement(InvoiceDocument, { model: buildPrintModel(order, SELLER, fiscal, "en") }));
    for (const text of ["UUID-ABC-123", "LONG-ID-789", "data:image/png;base64,QRDATA", "E-receipt", "Accepted"]) expect(withDoc, text).toContain(text);

    const without = html(React.createElement(InvoiceDocument, { model: buildPrintModel(order, SELLER, null, "en") }));
    expect(without).not.toMatch(/tax document|E-receipt|<img/i);
  });

  it("never prints a staff note", async () => {
    const { order } = await seedDeliveryOrder("print-inv-notes");
    const model = buildPrintModel(order, SELLER, null, "en");
    expect(JSON.stringify(model)).not.toContain("STAFF-ONLY-MARKER");
    expect(html(React.createElement(InvoiceDocument, { model }))).not.toContain("STAFF-ONLY-MARKER");
    expect(html(React.createElement(PackingSlipDocument, { model }))).not.toContain("STAFF-ONLY-MARKER");
  });
});

describe("printed packing slip", () => {
  it("lists what to pack and where it goes, with the customer's note and no prices", async () => {
    const { order } = await seedDeliveryOrder("print-slip");
    const out = html(React.createElement(PackingSlipDocument, { model: buildPrintModel(order, SELLER, null, "en") }));
    for (const text of ["Packing slip", `#${order.orderNumber}`, "Amira Said", "01012345678", "Maadi", "12 Road 9", "Pizza", "ring twice"]) {
      expect(out, text).toContain(text);
    }
    // 3 × Pizza: the quantity is there, the money is not.
    expect(out).toMatch(/>3</);
    for (const money of ["300.00", "42.00", "25.00", "367.00", "EGP", "VAT", "Total"]) expect(out, money).not.toContain(money);
  });

  it("is right-to-left Arabic when the store's language is Arabic", async () => {
    const { order } = await seedDeliveryOrder("print-slip-ar");
    const out = html(React.createElement(PackingSlipDocument, { model: buildPrintModel(order, SELLER, null, "ar") }));
    expect(out).toContain('dir="rtl"');
    for (const text of ["قائمة التجهيز", "بيتزا", "توصيل"]) expect(out, text).toContain(text);
  });
});
