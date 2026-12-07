import { describe, it, expect, vi, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { invalidIdResponse } from "./invalid-id";
import { enumQueryParam, dateQueryParam } from "./invalid-param";

/**
 * #176 — "the same guard covers other id-accepting routes, not just
 * /api/orders". Every handler below takes an id from a route param, a query
 * string or a request body and used to hand it to a `uuid` column as-is, so a
 * malformed one came back from Postgres as `invalid input syntax for type
 * uuid` — a 500.
 *
 * Each case is driven through the real handler with only authentication
 * stubbed. `withTenant` is replaced by a tripwire: the refusal must happen on
 * shape alone, BEFORE any tenant query runs.
 */

const TENANT = "11111111-1111-4111-8111-111111111111";
const USER = "22222222-2222-4222-8222-222222222222";
const OK = "33333333-3333-4333-8333-333333333333";
const BAD = "not-a-uuid";

const queryRan = vi.fn();
vi.mock("@/db/with-tenant", () => ({
  withTenant: async () => {
    queryRan();
    throw new Error("a tenant query ran before the id was validated");
  },
}));

const dashboardCtx = { tenantId: TENANT, user: { id: USER }, roleKeys: ["owner"] };
vi.mock("@/app/dashboard/inventory-permission", () => ({
  resolveInventoryContext: async () => ({ ctx: dashboardCtx, denied: null }),
}));
vi.mock("@/app/dashboard/purchasing-permission", () => ({
  resolvePurchasingContext: async () => ({ ctx: dashboardCtx, denied: null }),
  resolvePurchasingActor: async () => {
    queryRan();
    throw new Error("the purchasing actor was resolved before the id was validated");
  },
}));
vi.mock("@/app/dashboard/audit-permission", () => ({ requireAuditPermission: async () => dashboardCtx }));
vi.mock("@/server/auth/dashboard-context", () => ({ requireDashboardUser: async () => dashboardCtx }));
vi.mock("@/server/pos/require-cashier", () => ({
  requirePosCashier: async () => ({
    deviceId: OK, tenantId: TENANT, branchId: OK, cashierUserId: USER, cashierName: "C",
    permissions: ["pos:sell"], fingerprint: { ip: null, userAgent: null },
  }),
  assertPermission: () => {},
}));
vi.mock("@/server/tenancy", () => ({
  getTenantBySlug: async () => {
    queryRan();
    return { id: TENANT, slug: "roma", status: "active", country: "EG" };
  },
  isTenantServable: () => true,
}));

type Case = {
  /** Route module, relative to this directory. */
  route: string;
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  params?: Record<string, string>;
  query?: string;
  body?: unknown;
  /** The field the refusal must name. */
  field: string;
};

const poLine = (itemId: string) => ({ itemId, qtyOrdered: 1, unitCost: 1, uom: "kg" });
const saleLine = (over: Record<string, unknown> = {}) => ({ productId: OK, quantity: 1, selectedOptionIds: [], ...over });
const sale = (lines: unknown[]) => ({ clientOrderId: "c-1", expectedTotal: 1, lines });
const refund = (over: Record<string, unknown>) => ({
  clientRefundId: "r-1", kind: "full", reasonCode: "other", payments: [{ method: "cash", amount: 1 }], lines: [], ...over,
});

const CASES: Case[] = [
  // Public storefront reads.
  { route: "delivery-areas", method: "GET", query: `slug=roma&branch=${BAD}`, field: "branch" },
  { route: "menu", method: "GET", query: `slug=roma&branch=${BAD}`, field: "branch" },

  // Dashboard.
  { route: "audit/events", method: "GET", query: `actorUserId=${BAD}`, field: "actorUserId" },
  { route: "dashboard/notifications/mark-read", method: "POST", body: { ids: [OK, BAD] }, field: "ids" },

  // Inventory.
  { route: "inventory/adjustments", method: "POST", body: { itemId: BAD, locationId: OK, uom: "kg", baseQty: 1 }, field: "itemId" },
  { route: "inventory/adjustments", method: "POST", body: { itemId: OK, locationId: BAD, uom: "kg", baseQty: 1 }, field: "locationId" },
  { route: "inventory/adjustments", method: "POST", body: { itemId: OK, locationId: OK, uom: "kg", baseQty: 1, lotId: BAD }, field: "lotId" },
  { route: "inventory/counts", method: "POST", body: { branchId: BAD, locationId: OK }, field: "branchId" },
  { route: "inventory/counts", method: "POST", body: { branchId: OK, locationId: BAD }, field: "locationId" },
  { route: "inventory/counts", method: "POST", body: { branchId: OK, locationId: OK, lines: [{ itemId: BAD, countedQty: 1 }] }, field: "lines.itemId" },
  { route: "inventory/counts/[id]/commit", method: "POST", params: { id: BAD }, field: "id" },
  { route: "inventory/counts/[id]/lines", method: "POST", params: { id: BAD }, body: { lines: [{ itemId: OK, countedQty: 1 }] }, field: "id" },
  { route: "inventory/counts/[id]/lines", method: "POST", params: { id: OK }, body: { lines: [{ itemId: BAD, countedQty: 1 }] }, field: "lines.itemId" },
  { route: "inventory/items/[id]", method: "PATCH", params: { id: BAD }, body: { nameEn: "x" }, field: "id" },
  { route: "inventory/on-hand", method: "GET", query: `itemId=${BAD}`, field: "itemId" },
  { route: "inventory/on-hand", method: "GET", query: `locationId=${BAD}`, field: "locationId" },
  { route: "inventory/product-links", method: "POST", body: { productId: BAD, linkType: "recipe", recipeId: OK }, field: "productId" },
  { route: "inventory/product-links", method: "POST", body: { productId: OK, linkType: "recipe", recipeId: BAD }, field: "recipeId" },
  { route: "inventory/product-links", method: "POST", body: { productId: OK, linkType: "finished_good", itemId: BAD }, field: "itemId" },
  { route: "inventory/product-links", method: "POST", body: { productId: OK, variantId: BAD, linkType: "recipe", recipeId: OK }, field: "variantId" },
  { route: "inventory/product-links", method: "DELETE", query: `productId=${BAD}`, field: "productId" },
  { route: "inventory/product-links", method: "DELETE", query: `productId=${OK}&variantId=${BAD}`, field: "variantId" },
  { route: "inventory/receipts", method: "POST", body: { itemId: BAD, locationId: OK, uom: "kg", qty: 1 }, field: "itemId" },
  { route: "inventory/receipts", method: "POST", body: { itemId: OK, locationId: BAD, uom: "kg", qty: 1 }, field: "locationId" },
  { route: "inventory/recipes", method: "POST", body: { nameEn: "a", nameAr: "b", components: [{ itemId: BAD, qty: "1", uom: "kg" }] }, field: "components.itemId" },
  { route: "inventory/recipes/[id]", method: "GET", params: { id: BAD }, field: "id" },
  { route: "inventory/recipes/[id]", method: "PATCH", params: { id: BAD }, body: { nameEn: "a" }, field: "id" },
  { route: "inventory/recipes/[id]", method: "PATCH", params: { id: OK }, body: { components: [{ itemId: BAD, qty: "1", uom: "kg" }] }, field: "components.itemId" },
  { route: "inventory/reorder-rules", method: "PUT", body: { itemId: BAD, locationId: OK, reorderPoint: 1, reorderQty: 1 }, field: "itemId" },
  { route: "inventory/reorder-rules", method: "PUT", body: { itemId: OK, locationId: BAD, reorderPoint: 1, reorderQty: 1 }, field: "locationId" },
  { route: "inventory/reorder-rules", method: "PUT", body: { itemId: OK, locationId: OK, reorderPoint: 1, reorderQty: 1, preferredSupplierId: BAD }, field: "preferredSupplierId" },
  { route: "inventory/transfers", method: "POST", body: { itemId: BAD, fromLocationId: OK, toLocationId: USER, uom: "kg", baseQty: 1 }, field: "itemId" },
  { route: "inventory/transfers", method: "POST", body: { itemId: OK, fromLocationId: BAD, toLocationId: USER, uom: "kg", baseQty: 1 }, field: "fromLocationId" },
  { route: "inventory/transfers", method: "POST", body: { itemId: OK, fromLocationId: USER, toLocationId: BAD, uom: "kg", baseQty: 1 }, field: "toLocationId" },

  // Purchasing.
  { route: "purchase-orders", method: "POST", body: { supplierId: BAD, branchId: OK, lines: [poLine(OK)] }, field: "supplierId" },
  { route: "purchase-orders", method: "POST", body: { supplierId: OK, branchId: BAD, lines: [poLine(OK)] }, field: "branchId" },
  { route: "purchase-orders", method: "POST", body: { supplierId: OK, branchId: OK, lines: [poLine(BAD)] }, field: "lines.itemId" },
  { route: "purchase-orders/[id]", method: "GET", params: { id: BAD }, field: "id" },
  { route: "purchase-orders/[id]", method: "PATCH", params: { id: BAD }, body: { supplierId: OK, branchId: OK, lines: [poLine(OK)] }, field: "id" },
  { route: "purchase-orders/[id]", method: "PATCH", params: { id: OK }, body: { supplierId: BAD, branchId: OK, lines: [poLine(OK)] }, field: "supplierId" },
  { route: "purchase-orders/[id]", method: "PATCH", params: { id: OK }, body: { supplierId: OK, branchId: OK, lines: [poLine(BAD)] }, field: "lines.itemId" },
  { route: "purchase-orders/[id]/cancel", method: "POST", params: { id: BAD }, field: "id" },
  { route: "purchase-orders/[id]/close", method: "POST", params: { id: BAD }, field: "id" },
  { route: "purchase-orders/[id]/send", method: "POST", params: { id: BAD }, field: "id" },
  { route: "purchase-orders/[id]/variance", method: "GET", params: { id: BAD }, field: "id" },
  { route: "purchase-orders/[id]/invoice", method: "PATCH", params: { id: BAD }, body: { invoiceTotal: 1 }, field: "id" },
  { route: "purchase-orders/[id]/receipts", method: "POST", params: { id: BAD }, body: { lines: [{ poLineId: OK, receivedQty: 1, uom: "kg" }] }, field: "id" },
  { route: "purchase-orders/[id]/receipts", method: "POST", params: { id: OK }, body: { lines: [{ poLineId: BAD, receivedQty: 1, uom: "kg" }] }, field: "lines.poLineId" },
  { route: "suppliers/[id]", method: "PATCH", params: { id: BAD }, body: { name: "x" }, field: "id" },
  { route: "suppliers/[id]/items", method: "GET", params: { id: BAD }, field: "id" },
  { route: "suppliers/[id]/items", method: "POST", params: { id: BAD }, body: { itemId: OK }, field: "id" },
  { route: "suppliers/[id]/items", method: "POST", params: { id: OK }, body: { itemId: BAD }, field: "itemId" },

  // POS.
  { route: "pos/v1/login", method: "POST", body: { slug: "roma", email: "a@b.co", password: "x", branchId: BAD }, field: "branchId" },
  { route: "pos/v1/held-tickets/[id]", method: "DELETE", params: { id: BAD }, field: "id" },
  { route: "pos/v1/reports/z", method: "GET", query: `shiftId=${BAD}`, field: "shiftId" },
  { route: "pos/v1/sales", method: "GET", query: `cashier=${BAD}`, field: "cashier" },
  { route: "pos/v1/sales", method: "GET", query: `branchId=${BAD}`, field: "branchId" },
  { route: "pos/v1/sales", method: "POST", body: sale([saleLine({ productId: BAD })]), field: "lines.productId" },
  { route: "pos/v1/sales", method: "POST", body: sale([saleLine({ variantId: BAD })]), field: "lines.variantId" },
  { route: "pos/v1/sales", method: "POST", body: sale([saleLine({ selectedOptionIds: [BAD] })]), field: "lines.selectedOptionIds" },
  { route: "pos/v1/sales/[id]", method: "GET", params: { id: BAD }, field: "id" },
  { route: "pos/v1/sales/[id]/payments", method: "POST", params: { id: BAD }, body: { clientPaymentId: "p-1", method: "cash", amount: 1 }, field: "id" },
  { route: "pos/v1/sales/[id]/reprint", method: "POST", params: { id: BAD }, field: "id" },
  { route: "pos/v1/sales/[id]/refund", method: "POST", params: { id: BAD }, body: refund({}), field: "id" },
  { route: "pos/v1/sales/[id]/refund", method: "POST", params: { id: OK }, body: refund({ lines: [{ orderItemId: BAD, quantity: 1, amount: 1, restock: false }] }), field: "lines.orderItemId" },
  { route: "pos/v1/sales/[id]/refund", method: "POST", params: { id: OK }, body: refund({ shiftId: BAD }), field: "shiftId" },
  { route: "pos/v1/shifts/close", method: "POST", body: { shiftId: BAD, count: { countedTotal: 1 } }, field: "shiftId" },
];

async function call(c: Case): Promise<Response> {
  const mod = (await import(`./${c.route}/route`)) as Record<string, (req: NextRequest, ctx: unknown) => Promise<Response>>;
  const req = new NextRequest(`http://localhost/api/${c.route}${c.query ? `?${c.query}` : ""}`, {
    method: c.method,
    ...(c.body !== undefined ? { body: JSON.stringify(c.body), headers: { "content-type": "application/json" } } : {}),
  });
  return mod[c.method](req, { params: Promise.resolve(c.params ?? {}) });
}

describe("id-accepting routes refuse a malformed UUID before any query (#176)", () => {
  beforeEach(() => queryRan.mockClear());

  it.each(CASES)("$method /api/$route — $field", async (c) => {
    const res = await call(c);
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "invalid_id", field: c.field });
    expect(queryRan).not.toHaveBeenCalled();
  });
});

/**
 * #176 review — the same defect one column type over. A list route's filter
 * that lands in a Postgres ENUM column (`?status=`, `?kind=`, …) was cast in
 * TypeScript and handed to the driver, so a value outside the enum came back
 * as `invalid input value for enum` — another 500 for a routine bad request.
 */
const ENUM_CASES: Case[] = [
  { route: "purchase-orders", method: "GET", query: "status=bogus", field: "status" },
  { route: "inventory/counts", method: "GET", query: "status=bogus", field: "status" },
  { route: "inventory/items", method: "GET", query: "kind=bogus", field: "kind" },
  { route: "dashboard/notifications", method: "GET", query: "type=bogus", field: "type" },
  { route: "dashboard/notifications", method: "GET", query: "severity=bogus", field: "severity" },
  { route: "audit/events", method: "GET", query: "actorType=bogus", field: "actorType" },
  // Not an enum, but the same failure on the same route: an unparseable date
  // became an Invalid Date, which throws ("Invalid time value") when the
  // driver serialises it — a 500 again.
  { route: "audit/events", method: "GET", query: "from=bogus", field: "from" },
  { route: "audit/events", method: "GET", query: "to=bogus", field: "to" },
];

describe("list routes refuse a filter value outside its enum before any query (#176)", () => {
  beforeEach(() => queryRan.mockClear());

  it.each(ENUM_CASES)("$method /api/$route?$query", async (c) => {
    const res = await call(c);
    expect(res.status).toBe(422);
    const body = await res.json();
    expect(body).toMatchObject({ code: "invalid_parameter", field: c.field });
    expect(JSON.stringify(body)).not.toContain("bogus"); // the value is never echoed
    expect(queryRan).not.toHaveBeenCalled();
  });
});

describe("enumQueryParam", () => {
  const allowed = ["draft", "sent"] as const;
  const params = (query: string) => new URLSearchParams(query);

  it("returns a value that is in the enum", () => {
    expect(enumQueryParam(params("status=sent"), "status", allowed)).toEqual({ value: "sent", invalid: null });
  });

  it.each(["", "other=1", "status="])("treats %j as no filter", (query) => {
    expect(enumQueryParam(params(query), "status", allowed)).toEqual({ value: undefined, invalid: null });
  });

  it.each(["SENT", " sent", "sent,draft", "'; drop table orders; --"])("refuses %j with 422, the field and the allowed values", async (value) => {
    const { invalid } = enumQueryParam(params(`status=${encodeURIComponent(value)}`), "status", allowed);
    expect(invalid?.status).toBe(422);
    expect(await invalid!.json()).toEqual({
      error: "Invalid status", code: "invalid_parameter", field: "status", allowed: ["draft", "sent"],
    });
  });
});

describe("dateQueryParam", () => {
  const params = (query: string) => new URLSearchParams(query);

  it("parses an ISO date or timestamp", () => {
    expect(dateQueryParam(params("from=2026-07-24"), "from").value).toEqual(new Date("2026-07-24"));
    expect(dateQueryParam(params("from=2026-07-24T10:00:00.000Z"), "from").value).toEqual(new Date("2026-07-24T10:00:00.000Z"));
  });

  it.each(["", "to=2026-01-01", "from="])("treats %j as no filter", (query) => {
    expect(dateQueryParam(params(query), "from")).toEqual({ value: undefined, invalid: null });
  });

  it("refuses what does not parse with 422, naming the field and never echoing the value", async () => {
    const { invalid } = dateQueryParam(params("from=yesterday-ish"), "from");
    expect(invalid?.status).toBe(422);
    expect(await invalid!.json()).toEqual({ error: "Invalid from", code: "invalid_parameter", field: "from" });
  });
});

describe("invalidIdResponse", () => {
  it("passes when every required id is a UUID and optional ones are absent", () => {
    expect(invalidIdResponse({ id: OK, lines: [OK, USER] }, { lotId: undefined, areaId: null, extra: [] })).toBeNull();
  });

  it("names the first malformed field and never echoes the value", async () => {
    const res = invalidIdResponse({ id: OK }, { lotId: "'; drop table orders; --" });
    expect(res?.status).toBe(422);
    const body = await res!.json();
    expect(body).toEqual({ error: "Invalid lotId", code: "invalid_id", field: "lotId" });
  });

  it.each([undefined, null, "", 7, {}, "33333333-3333-4333-8333-33333333333"])("refuses %j as a required id", (value) => {
    expect(invalidIdResponse({ id: value })?.status).toBe(422);
  });

  it("treats an empty string as malformed even when the id is optional", () => {
    expect(invalidIdResponse({}, { variantId: "" })?.status).toBe(422);
  });

  it("checks every element of an array", () => {
    expect(invalidIdResponse({ ids: [OK, BAD] })?.status).toBe(422);
  });
});
