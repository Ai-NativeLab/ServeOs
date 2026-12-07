import { NextResponse } from "next/server";
import { requireDashboardUser, authorizeDashboardOrRedirect } from "@/server/auth/dashboard-context";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import { authorize, UnauthorizedError } from "@/server/rbac/authorize";
import type { Permission } from "@/server/rbac/permissions";
import { branches } from "@/server/branches/schema";
import { tenants } from "@/server/tenancy/schema";
import { withTenant } from "@/db/with-tenant";
import { NoBranchError, InvalidPoInputError } from "@/server/purchasing/errors";
import { listActingBranches } from "@/server/purchasing/acting-branches";
import { eq } from "drizzle-orm";
import type { VerticalId } from "@/server/verticals/types";
import type { PurchasingActor } from "@/server/purchasing/suppliers";

/**
 * Gates every suppliers + purchase-orders surface (owner/manager only — staff
 * hold neither `purchasing:manage` nor `suppliers:manage`).
 */
export async function requirePurchasingPermission(perm: Permission): Promise<DashboardContext> {
  const ctx = await requireDashboardUser();
  await authorizeDashboardOrRedirect(ctx, perm);
  return ctx;
}

export const requireSuppliersPermission = requirePurchasingPermission;

/** requireDashboardUser signals "no session" by throwing redirect("/login"). */
const isLoginRedirect = (e: unknown): boolean =>
  typeof (e as { digest?: unknown } | null)?.digest === "string" &&
  (e as { digest: string }).digest.startsWith("NEXT_REDIRECT");

/**
 * Resolves the dashboard context for a route, or the response to return
 * instead (403 for a missing permission, 401 for no session) — the same ladder
 * inventory-permission.ts uses, so an API caller gets a status it can act on
 * instead of an opaque redirect to the HTML login form.
 */
export async function resolvePurchasingContext(
  perm: Permission,
): Promise<{ ctx: DashboardContext; denied: null } | { ctx: null; denied: NextResponse }> {
  try {
    // NOT the page wrapper above: that one redirects to the denial screen
    // (#172), which this catch would misread as "no session" → 401. An API
    // caller gets the throwing authorize() and a 403 it can act on.
    const ctx = await requireDashboardUser();
    authorize(ctx.roleKeys, perm);
    return { ctx, denied: null };
  } catch (e) {
    if (e instanceof UnauthorizedError) {
      return { ctx: null, denied: NextResponse.json({ error: "Forbidden" }, { status: 403 }) };
    }
    if (isLoginRedirect(e)) {
      return { ctx: null, denied: NextResponse.json({ error: "Unauthorized" }, { status: 401 }) };
    }
    throw e;
  }
}

/**
 * Builds the PurchasingActor for a dashboard request. `vertical` is derived
 * server-side from the tenant, and so is `branchId` unless the caller names one.
 *
 * WITHOUT `branchId` the actor is the tenant's first branch, as it always was:
 * the dashboard user's session carries no branch, and most purchasing writes
 * (suppliers, a PO that states its own branch) only need one to attribute the
 * audit row to.
 *
 * WITH `branchId` — a branch the user chose in a form (#158: a reorder rule is
 * for ONE branch, and a multi-branch tenant must be able to say which) — it is
 * never trusted as sent: it must be one of `listActingBranches`, the branches
 * this user may act for. Anything else is refused, so a request still cannot
 * attribute an audit row, a rule or a PO to a branch outside that set.
 */
export async function resolvePurchasingActor(ctx: DashboardContext, branchId?: string): Promise<PurchasingActor> {
  const vertical = await withTenant(ctx.tenantId, async (tx) => {
    const [t] = await tx.select({ vertical: tenants.vertical }).from(tenants).where(eq(tenants.id, ctx.tenantId)).limit(1);
    return (t?.vertical ?? "restaurant") as VerticalId;
  });

  if (branchId !== undefined) {
    const allowed = await listActingBranches(ctx.tenantId, ctx.roleKeys);
    if (!allowed.some((b) => b.id === branchId)) {
      throw new InvalidPoInputError("branchId is not a branch you can act for");
    }
    return { tenantId: ctx.tenantId, branchId, actorUserId: ctx.user.id, vertical };
  }

  const first = await withTenant(ctx.tenantId, async (tx) => {
    const [branch] = await tx.select({ id: branches.id }).from(branches).orderBy(branches.sortOrder).limit(1);
    return branch;
  });
  // A tenant with no branch cannot own a PO (branch_id is a NOT NULL uuid FK)
  // and cannot be audited against one. Failing here with a clear domain error
  // beats `?? ""` reaching a uuid column as `invalid input syntax` -> 500.
  if (!first) throw new NoBranchError();
  return { tenantId: ctx.tenantId, branchId: first.id, actorUserId: ctx.user.id, vertical };
}
