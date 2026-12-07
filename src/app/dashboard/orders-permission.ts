import { requireDashboardUser, authorizeDashboardOrRedirect } from "@/server/auth/dashboard-context";
import type { DashboardContext } from "@/server/auth/dashboard-context";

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
