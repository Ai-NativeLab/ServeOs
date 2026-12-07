import { and, asc, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users, roles, userRoles } from "@/server/auth/schema";
import { can } from "@/server/rbac/authorize";
import type { RoleKey } from "@/server/rbac/permissions";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { orders, type Order } from "./schema";
import { OrderAssigneeInvalidError, OrderNotFoundError } from "./errors";
import type { OrderActor } from "./notes";

/**
 * Assigning an order to a staff member (G7, spec §7).
 *
 * Who may be assigned: an ACTIVE user of this tenant holding `orders:manage`
 * through at least one role — the people who can actually open the order. Who
 * may assign: anyone with `orders:manage` (enforced by the caller's gate).
 */

export type AssignableStaff = { id: string; name: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * `users` / `roles` are control tables with no RLS, read through the global
 * `db` — so the tenant predicate here is the ONLY thing scoping this query.
 * It is not optional and it is not redundant.
 */
export async function listAssignableStaff(tenantId: string): Promise<AssignableStaff[]> {
  const rows = await db
    .select({ id: users.id, name: users.name, roleKey: roles.key })
    .from(users)
    .innerJoin(userRoles, eq(userRoles.userId, users.id))
    .innerJoin(roles, eq(roles.id, userRoles.roleId))
    .where(and(eq(users.tenantId, tenantId), eq(users.status, "active")))
    .orderBy(asc(users.name), asc(users.id));
  // A user may hold several roles; one that can manage orders is enough.
  // `roles.key` is free text in the database; `can` simply answers false for a
  // key it does not know.
  const seen = new Map<string, AssignableStaff>();
  for (const r of rows) {
    if (!seen.has(r.id) && can([r.roleKey as RoleKey], "orders:manage")) seen.set(r.id, { id: r.id, name: r.name });
  }
  return [...seen.values()];
}

/** Assign (`assigneeUserId` set) or unassign (`null`). A no-op when nothing changes. */
export async function assignOrder(
  tenantId: string, orderId: string, assigneeUserId: string | null, actor: OrderActor,
): Promise<Order> {
  // Resolved BEFORE the tenant transaction opens — `listAssignableStaff` reads
  // through `db`, a second pool connection (see addOrderNote for the rule).
  let assignee: AssignableStaff | null = null;
  if (assigneeUserId !== null) {
    assignee = UUID.test(assigneeUserId)
      ? (await listAssignableStaff(tenantId)).find((s) => s.id === assigneeUserId) ?? null
      : null;
    if (!assignee) throw new OrderAssigneeInvalidError();
  }

  return withTenant(tenantId, async (tx) => {
    // Row lock: two people assigning the same order at once must produce two
    // ordered audit events, each naming the assignee it actually replaced.
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1).for("update");
    if (!order) throw new OrderNotFoundError();
    const next = assignee?.id ?? null;
    if (order.assignedUserId === next) return order;

    const [updated] = await tx.update(orders)
      .set({ assignedUserId: next, assignedAt: next ? new Date() : null, updatedAt: new Date() })
      .where(eq(orders.id, orderId))
      .returning();

    await recordAuditEvent(
      { tenantId, branchId: order.branchId, actorUserId: actor.actorUserId, fingerprint: actor.fingerprint ?? emptyFingerprint() },
      {
        action: next ? "order.assigned" : "order.unassigned", entityType: "order", entityId: orderId,
        summary: next ? `Order #${order.orderNumber} assigned` : `Order #${order.orderNumber} unassigned`,
        // User ids, not names: the chain records who by reference.
        metadata: { before: order.assignedUserId, after: next, roleKey: actor.roleKey ?? null },
        actorType: "user",
      },
      tx,
    );
    return updated;
  });
}
