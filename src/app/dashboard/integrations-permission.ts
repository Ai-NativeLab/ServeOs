import { requireDashboardUser, authorizeDashboardOrRedirect, type DashboardContext } from "@/server/auth/dashboard-context";

/**
 * Gates the API keys and webhook settings (#262), pages and Server Actions
 * alike. `integrations:manage` is OWNER ONLY (precedent: `fiscal:manage`): a
 * key reads customer personal data and changes orders with no human in the
 * loop; an endpoint ships order data to a third party. A refusal redirects to
 * the denial screen, like `requireTenantManagePermission`.
 */
export async function requireIntegrationsPermission(): Promise<DashboardContext> {
  const ctx = await requireDashboardUser();
  await authorizeDashboardOrRedirect(ctx, "integrations:manage");
  return ctx;
}
