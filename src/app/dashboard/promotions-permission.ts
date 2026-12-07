import { requireDashboardUser, authorizeDashboardOrRedirect } from "@/server/auth/dashboard-context";
import type { DashboardContext } from "@/server/auth/dashboard-context";

/** Coupons and offers (#225): owner and manager (`promotions:manage`). */
export async function requirePromotionsPermission(): Promise<DashboardContext> {
  const ctx = await requireDashboardUser();
  await authorizeDashboardOrRedirect(ctx, "promotions:manage");
  return ctx;
}
