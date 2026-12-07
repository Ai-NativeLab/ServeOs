import { describe, it, expect, vi } from "vitest";
import { NextRequest } from "next/server";
import { db } from "@/db/client";
import { users } from "@/server/auth/schema";
import { seedInventoryTenant, seedItem } from "@/server/inventory/test-helpers";
import { createSupplier } from "@/server/purchasing/suppliers";
import { createDraftPo } from "@/server/purchasing/service";
import { stockCounts } from "@/server/inventory/schema";
import { withTenant } from "@/db/with-tenant";
import { seedLocation } from "@/server/inventory/test-helpers";

/**
 * #176 review — `GET /api/purchase-orders?status=…` (and the stock-counts list)
 * cast the query value straight into a Postgres enum column, so a value outside
 * the enum still answered 500. Driven here against the real database, with only
 * the session stubbed: the tripwire suite in ../invalid-id.test.ts proves the
 * refusal happens before any query; this proves the filter still WORKS.
 */

type Ctx = { tenantId: string; user: { id: string }; roleKeys: string[] };
let currentUser: Ctx | null = null;
vi.mock("@/server/auth/dashboard-context", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/server/auth/dashboard-context")>()),
  requireDashboardUser: async () => {
    if (!currentUser) throw new Error("no session");
    return currentUser;
  },
}));

import { GET as listPurchaseOrders } from "./route";
import { GET as listCounts } from "../inventory/counts/route";

async function seed() {
  const { tenantId, branchId } = await seedInventoryTenant();
  const [owner] = await db.insert(users).values({
    tenantId, name: "Owner", email: `own-${crypto.randomUUID().slice(0, 8)}@x.com`, status: "active",
  }).returning({ id: users.id });
  currentUser = { tenantId, user: { id: owner.id }, roleKeys: ["owner"] };
  const actor = { tenantId, branchId, actorUserId: owner.id, vertical: "restaurant" as const };
  const supplierId = await createSupplier(actor, { name: "Cairo Fresh", email: "orders@cairofresh.example" });
  const itemId = await seedItem(tenantId, { nameEn: "Tomatoes", baseUom: "kg" });
  await createDraftPo(actor, { supplierId, branchId, lines: [{ itemId, qtyOrdered: 1, uom: "kg", unitCost: 1 }] });
  const locationId = await seedLocation(tenantId, branchId, "kitchen");
  await withTenant(tenantId, (tx) => tx.insert(stockCounts).values({
    tenantId, branchId, locationId, startedByUserId: owner.id,
  }));
  return { tenantId };
}

const get = (path: string) => new NextRequest(`http://localhost/api/${path}`);

describe("GET /api/purchase-orders?status (#176)", () => {
  it("filters by a real status, and lists everything when the filter is absent or empty", async () => {
    await seed();
    const count = async (query: string) =>
      ((await (await listPurchaseOrders(get(`purchase-orders${query}`))).json()) as { purchaseOrders: unknown[] }).purchaseOrders.length;
    expect(await count("?status=draft")).toBe(1);
    expect(await count("?status=sent")).toBe(0);
    expect(await count("")).toBe(1);
    expect(await count("?status=")).toBe(1);
  });

  it("answers 422 with a code for a status that is not one — not a 500 from the enum cast", async () => {
    await seed();
    const res = await listPurchaseOrders(get("purchase-orders?status=bogus"));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "invalid_parameter", field: "status" });
  });
});

describe("GET /api/inventory/counts?status (#176)", () => {
  it("filters by a real status and refuses one that is not, with 422", async () => {
    await seed();
    const open = await listCounts(get("inventory/counts?status=open"));
    expect(((await open.json()) as unknown[]).length).toBe(1);
    const committed = await listCounts(get("inventory/counts?status=committed"));
    expect(((await committed.json()) as unknown[]).length).toBe(0);

    const res = await listCounts(get("inventory/counts?status=bogus"));
    expect(res.status).toBe(422);
    expect(await res.json()).toMatchObject({ code: "invalid_parameter", field: "status" });
  });
});
