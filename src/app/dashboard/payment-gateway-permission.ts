import { requireDashboardUser, type DashboardContext } from "@/server/auth/dashboard-context";
import { authorize } from "@/server/rbac/authorize";

/**
 * Gates the online payment gateway settings (#49). `payments:manage` is OWNER
 * ONLY: these are the keys that move the merchant's money. Mirrors
 * `./fiscal-permission`: `requireDashboardUser` (redirects to /login) then
 * `authorize`, which throws `UnauthorizedError`.
 */
export async function requirePaymentGatewayPermission(): Promise<DashboardContext> {
  const ctx = await requireDashboardUser();
  authorize(ctx.roleKeys, "payments:manage");
  return ctx;
}
