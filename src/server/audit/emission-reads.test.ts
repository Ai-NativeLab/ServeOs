import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users } from "@/server/auth/schema";
import { auditEvents } from "./schema";
import { verifyChain } from "./verifier";
import { recordFinancialView, recordCustomerPiiView, recordCustomerProfileView, recordCustomerDirectoryView, recordMissedOrdersListView, recordMissedOrderView } from "./read-events";
import type { AuditActorInput } from "./service";

const fp = () => ({ deviceId: null, deviceTokenHash: null, appVersion: null, ip: null, userAgent: null });

async function eventsFor(tenantId: string, action: string) {
  return withTenant(tenantId, (tx) =>
    tx.select().from(auditEvents).where(and(eq(auditEvents.tenantId, tenantId), eq(auditEvents.action, action))));
}

let n = 0;
async function seed() {
  const [t] = await db.insert(tenants).values({ slug: `audit-reads-${n++}`, name: "T", country: "EG" }).returning();
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "Owner", email: `reads-${n}@x.com`, status: "active" }).returning();
  const actor: AuditActorInput = { actorUserId: u.id, actorType: "user", roleKey: "owner", fingerprint: fp() };
  return { tenantId: t.id, actor };
}

describe("sensitive read emission", () => {
  it("recordFinancialView writes one report.financial_viewed as a user", async () => {
    const { tenantId, actor } = await seed();
    await recordFinancialView(tenantId, actor);
    const [row] = await eventsFor(tenantId, "report.financial_viewed");
    expect(row).toBeDefined();
    expect(row.actorType).toBe("user");
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });

  it("recordCustomerPiiView writes one customer.pii_viewed naming the fields (not values)", async () => {
    const { tenantId, actor } = await seed();
    await recordCustomerPiiView(tenantId, "order-123", actor);
    const [row] = await eventsFor(tenantId, "customer.pii_viewed");
    expect(row.entityId).toBe("order-123");
    expect(row.metadata).toMatchObject({ fields: ["customerName", "customerPhone", "addressText"] });
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });

  it("recordCustomerProfileView writes one customer.pii_viewed for a registered customer, naming fields not values", async () => {
    const { tenantId, actor } = await seed();
    await recordCustomerProfileView(tenantId, { kind: "registered", ref: "customer-1" }, actor);
    const [row] = await eventsFor(tenantId, "customer.pii_viewed");
    expect(row.entityType).toBe("customer");
    expect(row.entityId).toBe("customer-1");
    expect(row.actorType).toBe("user");
    expect(row.metadata).toMatchObject({ view: "customer_detail", kind: "registered", fields: ["name", "phone", "email", "addressText", "orderHistory"], roleKey: "owner" });
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });

  it("recordCustomerProfileView records a guest by the order the page was opened from, never by phone", async () => {
    const { tenantId, actor } = await seed();
    await recordCustomerProfileView(tenantId, { kind: "guest", ref: "order-9" }, actor);
    const [row] = await eventsFor(tenantId, "customer.pii_viewed");
    expect(row.entityType).toBe("order");
    expect(row.entityId).toBe("order-9");
    expect(row.metadata).toMatchObject({ view: "customer_detail", kind: "guest", fields: ["name", "phone", "orderHistory"] });
  });

  it("recordCustomerDirectoryView records that the list was viewed and whether it was searched — not what was searched for", async () => {
    const { tenantId, actor } = await seed();
    await recordCustomerDirectoryView(tenantId, { page: 2, searched: true, shown: 7 }, actor);
    const [row] = await eventsFor(tenantId, "customer.directory_viewed");
    expect(row.entityType).toBe("customer");
    expect(row.entityId).toBe("directory");
    expect(row.metadata).toEqual({ page: 2, searched: true, shown: 7, fields: ["name", "phone", "email"], roleKey: "owner" });
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });

  it("recordMissedOrdersListView records that the missed-orders list was viewed, never the search text", async () => {
    const { tenantId, actor } = await seed();
    await recordMissedOrdersListView(tenantId, { page: 1, searched: true, shown: 3 }, actor);
    const [row] = await eventsFor(tenantId, "missed_order.list_viewed");
    expect(row.entityType).toBe("missed_order");
    expect(row.entityId).toBe("list");
    expect(row.metadata).toEqual({ page: 1, searched: true, shown: 3, fields: ["name", "phone", "cart"], roleKey: "owner" });
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });

  it("recordMissedOrderView records which missed order's details were opened, naming fields not values", async () => {
    const { tenantId, actor } = await seed();
    await recordMissedOrderView(tenantId, "missed-1", actor);
    const [row] = await eventsFor(tenantId, "missed_order.viewed");
    expect(row.entityId).toBe("missed-1");
    expect(row.actorType).toBe("user");
    expect(row.metadata).toEqual({ fields: ["name", "phone", "address", "answers", "cart"], roleKey: "owner" });
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });
});
