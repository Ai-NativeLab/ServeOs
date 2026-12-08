import { requireDashboardUser, authorizeDashboardOrRedirect } from "@/server/auth/dashboard-context";
import type { DashboardContext } from "@/server/auth/dashboard-context";

/** Transaction reconciliation (#50): owner and manager (`reconciliation:manage`). */
export async function requireReconciliationPermission(): Promise<DashboardContext> {
  const ctx = await requireDashboardUser();
  await authorizeDashboardOrRedirect(ctx, "reconciliation:manage");
  return ctx;
}
