import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { orderNotes, orderEditEvents, type OrderEditSnapshot } from "./schema";
import { seedOrderingTenant, insertOrders } from "./test-helpers";

const SNAPSHOT: OrderEditSnapshot = {
  fulfillmentType: "pickup", deliveryAreaId: null, deliveryAreaName: null, deliveryAddressText: null, notes: null,
  items: [], subtotal: "0.00", discountAmount: "0.00", serviceChargeAmount: null, vatAmount: "0.00",
  deliveryFee: "0.00", total: "0.00",
};

/** A tenant with one order carrying one staff note and one edit event. */
async function seedWithRows(slug: string) {
  const f = await seedOrderingTenant(slug);
  const [orderId] = await insertOrders(f, [{}]);
  await withTenant(f.tenantId, async (tx) => {
    await tx.insert(orderNotes).values({ tenantId: f.tenantId, orderId, authorUserId: f.userId, authorName: "Staff", body: "call first" });
    await tx.insert(orderEditEvents).values({
      tenantId: f.tenantId, orderId, editedByUserId: f.userId, editorName: "Staff",
      changes: { before: SNAPSHOT, after: SNAPSHOT },
    });
  });
  return { ...f, orderId };
}

describe("order operations tables RLS (G7)", () => {
  it.each([
    ["order_notes", orderNotes as never],
    ["order_edit_events", orderEditEvents as never],
  ])("%s isolates per tenant and fails closed outside withTenant", async (_name, table) => {
    const a = await seedWithRows("rls-ops-a");
    const b = await seedOrderingTenant("rls-ops-b"); // owns no rows in either table

    const mine = await withTenant(a.tenantId, (tx) => tx.select().from(table));
    const theirs = await withTenant(b.tenantId, (tx) => tx.select().from(table));
    const noTenant = await db.select().from(table);
    expect(mine).toHaveLength(1);
    expect(theirs).toHaveLength(0);
    expect(noTenant).toHaveLength(0);
  });

  it("refuses a note written under one tenant's context for another tenant's order", async () => {
    const a = await seedWithRows("rls-ops-c");
    const b = await seedOrderingTenant("rls-ops-d");
    await expect(withTenant(b.tenantId, (tx) =>
      tx.insert(orderNotes).values({ tenantId: a.tenantId, orderId: a.orderId, authorName: "Intruder", body: "x" }),
    )).rejects.toThrow();
  });

  it("refuses an edit event written under one tenant's context for another tenant", async () => {
    const a = await seedWithRows("rls-ops-e");
    const b = await seedOrderingTenant("rls-ops-f");
    await expect(withTenant(b.tenantId, (tx) =>
      tx.insert(orderEditEvents).values({
        tenantId: a.tenantId, orderId: a.orderId, editorName: "Intruder", changes: { before: SNAPSHOT, after: SNAPSHOT },
      }),
    )).rejects.toThrow();
  });
});
