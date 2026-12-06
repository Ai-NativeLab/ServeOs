import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { zatcaEgsUnits, zatcaOwnerAlerts, zatcaSubmissions, zatcaTenantConfig } from "./schema";
import { seedPosContext, openShiftForCtx } from "@/server/pos/test-helpers";
import { recordSale } from "@/server/pos/record-sale";

let n = 0;

/** A tenant with one row in each ZATCA table. */
async function seedZatcaRows() {
  const pos = await seedPosContext("owner");
  await openShiftForCtx(pos.ctx);
  const sale = await recordSale(pos.ctx, {
    clientOrderId: `rls-${n++}`,
    lines: [{ productId: pos.productId, quantity: 1, selectedOptionIds: [] }],
    expectedTotal: pos.total,
    payments: [{ clientPaymentId: `rls-p-${n++}`, method: "cash", amount: pos.total, tenderedAmount: pos.total }],
  });
  const tenantId = pos.tenantId;
  const unitId = await withTenant(tenantId, async (tx) => {
    const [unit] = await tx.insert(zatcaEgsUnits).values({
      tenantId, name: "Central", egsSerial: "1-ServeOS|2-test|3-unit",
    }).returning({ id: zatcaEgsUnits.id });
    await tx.insert(zatcaTenantConfig).values({
      tenantId, vatNumber: "399999999900003", sellerNameAr: "متجر", sellerId: "1010010000",
      addressJson: { street: "s", buildingNumber: "1234", district: "d", city: "c", postalCode: "12345" },
      defaultEgsUnitId: unit.id,
    });
    await tx.insert(zatcaSubmissions).values({ tenantId, kind: "simplified_invoice", orderId: sale.orderId });
    await tx.insert(zatcaOwnerAlerts).values({ tenantId, cause: "zatca-rejected", day: "2026-12-06" });
    return unit.id;
  });
  return { tenantId, unitId, orderId: sale.orderId };
}

async function bareTenant(): Promise<string> {
  const [t] = await db.insert(tenants).values({ slug: `zatca-bare-${n++}`, name: "Bare", country: "SA", status: "active" }).returning();
  return t.id;
}

describe("ZATCA tables RLS", () => {
  it.each([
    ["zatca_tenant_config", zatcaTenantConfig as never],
    ["zatca_egs_units", zatcaEgsUnits as never],
    ["zatca_submissions", zatcaSubmissions as never],
    ["zatca_owner_alerts", zatcaOwnerAlerts as never],
  ])("%s isolates per tenant and fails closed outside withTenant", async (_name, table) => {
    const a = await seedZatcaRows();
    const other = await bareTenant();
    const mine = await withTenant(a.tenantId, (tx) => tx.select().from(table));
    const theirs = await withTenant(other, (tx) => tx.select().from(table));
    const noTenant = await db.select().from(table);
    expect(mine.length).toBe(1);
    expect(theirs.length).toBe(0);
    expect(noTenant.length).toBe(0); // FORCE RLS fails closed without app.tenant_id
  });

  it("refuses a row written under another tenant's id", async () => {
    const a = await seedZatcaRows();
    const other = await bareTenant();
    await expect(withTenant(other, (tx) =>
      tx.insert(zatcaEgsUnits).values({ tenantId: a.tenantId, name: "x", egsSerial: "1-a|2-b|3-c" }),
    )).rejects.toThrow();
  });
});

describe("zatca_owner_alerts", () => {
  it("refuses an alert row written under another tenant's id", async () => {
    const a = await seedZatcaRows();
    const other = await bareTenant();
    await expect(withTenant(other, (tx) =>
      tx.insert(zatcaOwnerAlerts).values({ tenantId: a.tenantId, cause: "zatca-late", day: "2026-12-06" }),
    )).rejects.toThrow();
  });

  it("keeps one row per tenant, cause and day — and each tenant has its own", async () => {
    const a = await seedZatcaRows();
    const other = await bareTenant();
    // Same cause and day as tenant A's seeded row: fine for another tenant, refused twice for one.
    await withTenant(other, (tx) => tx.insert(zatcaOwnerAlerts).values({ tenantId: other, cause: "zatca-rejected", day: "2026-12-06" }));
    await expect(withTenant(a.tenantId, (tx) =>
      tx.insert(zatcaOwnerAlerts).values({ tenantId: a.tenantId, cause: "zatca-rejected", day: "2026-12-06" }),
    )).rejects.toThrow();
  });
});

describe("ZATCA table constraints", () => {
  it("refuses a second original document for the same sale", async () => {
    const a = await seedZatcaRows();
    await expect(withTenant(a.tenantId, (tx) =>
      tx.insert(zatcaSubmissions).values({ tenantId: a.tenantId, kind: "simplified_invoice", orderId: a.orderId }),
    )).rejects.toThrow();
  });

  it("refuses an invoice row with no order, and a credit note keyed on an order", async () => {
    const a = await seedZatcaRows();
    await expect(withTenant(a.tenantId, (tx) =>
      tx.insert(zatcaSubmissions).values({ tenantId: a.tenantId, kind: "simplified_invoice" }),
    )).rejects.toThrow();
    await expect(withTenant(a.tenantId, (tx) =>
      tx.insert(zatcaSubmissions).values({ tenantId: a.tenantId, kind: "simplified_credit_note", orderId: a.orderId }),
    )).rejects.toThrow();
  });

  it("refuses a partially signed row", async () => {
    const a = await seedZatcaRows();
    await expect(withTenant(a.tenantId, (tx) =>
      tx.update(zatcaSubmissions).set({ uuid: "8e6000cf-1a98-4174-b3e7-b5d5954bc10d", icv: 1 }),
    )).rejects.toThrow();
  });

  it("refuses a chain head with a counter but no hash", async () => {
    const a = await seedZatcaRows();
    await expect(withTenant(a.tenantId, (tx) => tx.update(zatcaEgsUnits).set({ lastIcv: 5 }))).rejects.toThrow();
  });

  it("never lets one sequence issue the same counter twice", async () => {
    const a = await seedZatcaRows();
    const signed = {
      egsUnitId: a.unitId, invoiceNumber: "1", icv: 1, previousInvoiceHash: "p", invoiceHash: "h", signedXml: "<x/>",
    };
    await withTenant(a.tenantId, (tx) =>
      tx.update(zatcaSubmissions).set({ ...signed, uuid: "00000000-0000-4000-8000-000000000001", status: "rejected" }));
    await expect(withTenant(a.tenantId, (tx) =>
      tx.insert(zatcaSubmissions).values({
        tenantId: a.tenantId, kind: "simplified_invoice", orderId: a.orderId, supersedesId: a.unitId,
        ...signed, uuid: "00000000-0000-4000-8000-000000000002",
      }),
    )).rejects.toThrow();
  });
});
