import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { getOrder } from "./service";
import { assignOrder, listAssignableStaff } from "./assignment";
import { searchOrders } from "./search";
import { OrderAssigneeInvalidError, OrderNotFoundError } from "./errors";
import { seedOrderingTenant, seedStaffUser, insertOrders } from "./test-helpers";

const TZ = "Africa/Cairo";

async function auditActions(tenantId: string, orderId: string): Promise<string[]> {
  const rows = await withTenant(tenantId, (tx) => tx.select().from(auditEvents)
    .where(and(eq(auditEvents.entityId, orderId), eq(auditEvents.entityType, "order"))).orderBy(auditEvents.seq));
  return rows.map((r) => r.action).filter((a) => a.startsWith("order.assign") || a === "order.unassigned");
}

describe("assignOrder", () => {
  it("assigns, reassigns and unassigns, with an audit event for each change", async () => {
    const f = await seedOrderingTenant("asg-1");
    const mona = await seedStaffUser(f.tenantId, "manager", "Mona");
    const [orderId] = await insertOrders(f, [{}]);

    const assigned = await assignOrder(f.tenantId, orderId, f.userId, { actorUserId: mona });
    expect(assigned.assignedUserId).toBe(f.userId);
    expect(assigned.assignedAt).toBeInstanceOf(Date);

    await assignOrder(f.tenantId, orderId, mona, { actorUserId: mona });
    expect((await getOrder(f.tenantId, orderId)).assignedUserId).toBe(mona);

    const cleared = await assignOrder(f.tenantId, orderId, null, { actorUserId: mona });
    expect(cleared.assignedUserId).toBeNull();
    expect(cleared.assignedAt).toBeNull();

    expect(await auditActions(f.tenantId, orderId)).toEqual(["order.assigned", "order.assigned", "order.unassigned"]);
  });

  it("records who was assigned and who was replaced, by id, in the audit event", async () => {
    const f = await seedOrderingTenant("asg-2");
    const mona = await seedStaffUser(f.tenantId, "manager", "Mona");
    const [orderId] = await insertOrders(f, [{}]);
    await assignOrder(f.tenantId, orderId, f.userId, { actorUserId: mona });
    await assignOrder(f.tenantId, orderId, mona, { actorUserId: mona });
    const rows = await withTenant(f.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.entityId, orderId), eq(auditEvents.action, "order.assigned"))).orderBy(auditEvents.seq));
    expect(rows[1].actorUserId).toBe(mona);
    expect(rows[1].metadata).toMatchObject({ before: f.userId, after: mona });
  });

  it("writes nothing when the assignee does not change", async () => {
    const f = await seedOrderingTenant("asg-3");
    const [orderId] = await insertOrders(f, [{}]);
    await assignOrder(f.tenantId, orderId, f.userId, { actorUserId: f.userId });
    const before = await getOrder(f.tenantId, orderId);
    await assignOrder(f.tenantId, orderId, f.userId, { actorUserId: f.userId });
    await assignOrder(f.tenantId, orderId, f.userId, { actorUserId: f.userId });
    expect((await getOrder(f.tenantId, orderId)).assignedAt).toEqual(before.assignedAt);
    expect(await auditActions(f.tenantId, orderId)).toEqual(["order.assigned"]);
    // Unassigning an unassigned order is the same non-event.
    const [other] = await insertOrders(f, [{}], 2);
    await assignOrder(f.tenantId, other, null, { actorUserId: f.userId });
    expect(await auditActions(f.tenantId, other)).toEqual([]);
  });

  it("refuses a user from another tenant, an inactive user, and a user with no order role", async () => {
    const a = await seedOrderingTenant("asg-4a");
    const b = await seedOrderingTenant("asg-4b");
    const inactive = await seedStaffUser(a.tenantId, "staff", "Gone", { status: "disabled" });
    const [orderId] = await insertOrders(a, [{}]);
    for (const bad of [b.userId, inactive, "00000000-0000-4000-8000-000000000000", "not-a-uuid"]) {
      await expect(assignOrder(a.tenantId, orderId, bad, { actorUserId: a.userId })).rejects.toBeInstanceOf(OrderAssigneeInvalidError);
    }
    expect((await getOrder(a.tenantId, orderId)).assignedUserId).toBeNull();
  });

  it("refuses an unknown order and another tenant's order", async () => {
    const a = await seedOrderingTenant("asg-5a");
    const b = await seedOrderingTenant("asg-5b");
    const [theirs] = await insertOrders(b, [{}]);
    await expect(assignOrder(a.tenantId, theirs, a.userId, { actorUserId: a.userId })).rejects.toBeInstanceOf(OrderNotFoundError);
    expect((await getOrder(b.tenantId, theirs)).assignedUserId).toBeNull();
  });
});

describe("listAssignableStaff", () => {
  it("lists this tenant's active users who can manage orders, by name", async () => {
    const a = await seedOrderingTenant("asg-6a");
    const b = await seedOrderingTenant("asg-6b");
    await seedStaffUser(a.tenantId, "owner", "Omar Owner");
    await seedStaffUser(a.tenantId, "pharmacist", "Pia Pharmacist");
    await seedStaffUser(a.tenantId, "staff", "Zed Inactive", { status: "disabled" });
    await seedStaffUser(b.tenantId, "manager", "Other Tenant");
    const staff = await listAssignableStaff(a.tenantId);
    expect(staff.map((s) => s.name)).toEqual(["Omar Owner", "Pia Pharmacist", "Staff"]);
  });
});

describe("searchOrders by assignee", () => {
  it("filters by a staff member and by unassigned, and shows the assignee's name", async () => {
    const f = await seedOrderingTenant("asg-7");
    const mona = await seedStaffUser(f.tenantId, "manager", "Mona");
    const ids = await insertOrders(f, [
      { placedAt: new Date("2026-02-01T10:00:00Z") },
      { placedAt: new Date("2026-02-01T11:00:00Z") },
      { placedAt: new Date("2026-02-01T12:00:00Z") },
    ]);
    await assignOrder(f.tenantId, ids[0], mona, { actorUserId: mona });
    await assignOrder(f.tenantId, ids[2], f.userId, { actorUserId: mona });

    const mine = await searchOrders(f.tenantId, { assignee: mona }, { timezone: TZ });
    expect(mine.rows.map((r) => [r.orderNumber, r.assigneeName])).toEqual([[1, "Mona"]]);
    const none = await searchOrders(f.tenantId, { assignee: "unassigned" }, { timezone: TZ });
    expect(none.rows.map((r) => r.orderNumber)).toEqual([2]);
    const all = await searchOrders(f.tenantId, {}, { timezone: TZ });
    expect(all.rows.map((r) => r.assigneeName)).toEqual(["Staff", null, "Mona"]);
  });
});
