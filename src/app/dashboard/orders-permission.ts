import { NextResponse } from "next/server";
import { requireDashboardUser, authorizeDashboardOrRedirect } from "@/server/auth/dashboard-context";
import type { DashboardContext } from "@/server/auth/dashboard-context";
import { authorize, UnauthorizedError } from "@/server/rbac/authorize";
import type { Permission } from "@/server/rbac/permissions";

export async function requireOrdersPermission(): Promise<DashboardContext> {
  const ctx = await requireDashboardUser();
  await authorizeDashboardOrRedirect(ctx, "orders:manage");
  return ctx;
}

/**
 * G7: changing what was ordered. `orders:edit` is owner + manager only —
 * narrower than the orders screen itself, so this is checked ON TOP of
 * `orders:manage`, never instead of it.
 */
export async function requireOrderEditPermission(): Promise<DashboardContext> {
  const ctx = await requireOrdersPermission();
  await authorizeDashboardOrRedirect(ctx, "orders:edit");
  return ctx;
}

/** `requireDashboardUser` signals "no session" by throwing `redirect("/login")`. */
const isLoginRedirect = (e: unknown): boolean =>
  typeof (e as { digest?: unknown } | null)?.digest === "string" &&
  (e as { digest: string }).digest.startsWith("NEXT_REDIRECT");

/**
 * The route-handler form of the gate: the context, or the response to return
 * instead — 403 for a signed-in user without the permission, 401 for no
 * session. Same ladder as `resolveInventoryContext`, for the same reason: the
 * page wrappers answer with a redirect, which a fetch or a file download
 * cannot act on.
 *
 * `orders:manage` is always required as well: the narrower order permissions
 * (`orders:export`, `orders:edit`) are additions to it, never substitutes.
 */
export async function resolveOrdersContext(
  permission: Permission,
): Promise<{ ctx: DashboardContext; denied: null } | { ctx: null; denied: NextResponse }> {
  try {
    const ctx = await requireDashboardUser();
    authorize(ctx.roleKeys, "orders:manage");
    authorize(ctx.roleKeys, permission);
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
