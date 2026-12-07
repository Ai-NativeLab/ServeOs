import { requireDashboardUser, authorizeDashboardOrRedirect } from "@/server/auth/dashboard-context";
import type { DashboardContext } from "@/server/auth/dashboard-context";

/** Owner-only `tracking:manage` (see `@/server/rbac/permissions`). */
export async function requireTrackingPermission(): Promise<DashboardContext> {
  const ctx = await requireDashboardUser();
  await authorizeDashboardOrRedirect(ctx, "tracking:manage");
  return ctx;
}
