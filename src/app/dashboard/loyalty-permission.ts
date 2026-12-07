import { requireDashboardUser, authorizeDashboardOrRedirect } from "@/server/auth/dashboard-context";
import type { DashboardContext } from "@/server/auth/dashboard-context";

/** Loyalty balances and the report (G13): whoever manages customers (`customers:manage`). */
export async function requireLoyaltyViewPermission(): Promise<DashboardContext> {
  const ctx = await requireDashboardUser();
  await authorizeDashboardOrRedirect(ctx, "customers:manage");
  return ctx;
}

/** Programme settings and goodwill adjustments (G13): `loyalty:manage` (owner, manager). */
export async function requireLoyaltyPermission(): Promise<DashboardContext> {
  const ctx = await requireDashboardUser();
  await authorizeDashboardOrRedirect(ctx, "loyalty:manage");
  return ctx;
}
