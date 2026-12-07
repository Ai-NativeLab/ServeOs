import { requireDashboardUser, authorizeDashboardOrRedirect } from "@/server/auth/dashboard-context";
import type { DashboardContext } from "@/server/auth/dashboard-context";

/** `feeds:manage` — owner and manager (see `@/server/rbac/permissions`). */
export async function requireFeedsPermission(): Promise<DashboardContext> {
  const ctx = await requireDashboardUser();
  await authorizeDashboardOrRedirect(ctx, "feeds:manage");
  return ctx;
}
