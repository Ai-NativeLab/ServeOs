import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { branches } from "@/server/branches/schema";
import { can } from "@/server/rbac/authorize";
import type { RoleKey } from "@/server/rbac/permissions";

export type ActingBranch = { id: string; name: string };

/**
 * The branches a dashboard user may do purchasing FOR (#158).
 *
 * A dashboard session carries no branch, and nothing in the data model assigns
 * a user to one: `purchasing:manage` is a tenant-wide permission, held by the
 * owner and the manager. So the answer today is "every ACTIVE branch of the
 * tenant, for a role that holds `purchasing:manage`; none otherwise".
 *
 * It is one function on purpose. Everything that lets a user pick a branch —
 * the reorder-rule form's choices, and the check that refuses a branch chosen
 * in a request — asks here, so the day staff are scoped to branches the rule
 * changes in one place.
 *
 * A deactivated branch is excluded: nothing new should be set up for a branch
 * that has been closed. Another tenant's branch can never appear — RLS hides
 * it, and the tenant predicate is there for the connections that bypass RLS.
 */
export async function listActingBranches(tenantId: string, roleKeys: RoleKey[]): Promise<ActingBranch[]> {
  if (!can(roleKeys, "purchasing:manage")) return [];
  return withTenant(tenantId, (tx) =>
    tx.select({ id: branches.id, name: branches.name }).from(branches)
      .where(and(eq(branches.tenantId, tenantId), eq(branches.isActive, true)))
      .orderBy(branches.sortOrder, branches.createdAt));
}
