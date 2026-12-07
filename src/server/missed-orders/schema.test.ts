import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { missedOrders } from "./schema";

async function tenant(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG" }).returning();
  return t;
}
const row = (tenantId: string, over: Partial<typeof missedOrders.$inferInsert> = {}) => ({
  tenantId, phone: "+201012345678", phoneKey: "1012345678", reason: "abandoned" as const, captureDay: "2026-12-08", ...over,
});

describe("missed_orders", () => {
  it("is invisible outside its tenant, fails closed without one, and refuses a row for another tenant (FORCE RLS)", async () => {
    const a = await tenant("mo-a");
    const b = await tenant("mo-b");
    await withTenant(a.id, (tx) => tx.insert(missedOrders).values(row(a.id)));
    expect(await withTenant(a.id, (tx) => tx.select().from(missedOrders))).toHaveLength(1);
    expect(await withTenant(b.id, (tx) => tx.select().from(missedOrders))).toHaveLength(0);
    expect(await db.select().from(missedOrders)).toHaveLength(0);
    await expect(withTenant(b.id, (tx) => tx.insert(missedOrders).values(row(a.id)))).rejects.toThrow();
  });

  it("holds one open record per phone per day, but any number of closed ones", async () => {
    const t = await tenant("mo-one");
    await withTenant(t.id, (tx) => tx.insert(missedOrders).values(row(t.id)));
    await expect(withTenant(t.id, (tx) => tx.insert(missedOrders).values(row(t.id)))).rejects.toThrow();
    await withTenant(t.id, (tx) => tx.insert(missedOrders).values(row(t.id, { status: "dismissed" })));
    await withTenant(t.id, (tx) => tx.insert(missedOrders).values(row(t.id, { captureDay: "2026-12-09" })));
    expect(await withTenant(t.id, (tx) => tx.select().from(missedOrders))).toHaveLength(3);
  });
});
