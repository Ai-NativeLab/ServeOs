import { requireDashboardUser } from "@/server/auth/dashboard-context";
import { pendingOrderCount } from "@/server/ordering/service";
import { unreadNotificationCount } from "@/server/notifications/service";
import { getVerticalTerms, selectStorefrontTemplate, type VerticalId } from "@/server/verticals";
import { dashboardNavItems } from "@/components/dashboard/nav-items";
import { Sidebar } from "@/components/dashboard/Sidebar";
import { Topbar } from "@/components/dashboard/Topbar";
import { Toaster } from "@/components/ui/sonner";
import { can } from "@/server/rbac/authorize";
import { tenantRealtimeConfig } from "@/server/realtime/token";
import { vapidPublicKey } from "@/server/order-alerts";

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  // The shell lets blocked statuses through so it can render the lockout
  // screen for them; enforcement then happens per page via
  // requireDashboardUser()/`*-permission.ts` wrappers (default-deny). INVARIANT:
  // every dashboard page must carry its own gate — an unguarded new page is
  // reachable by suspended tenants. See the invariant note on requireDashboardUser.
  const { user, tenantId, tenant, roleKeys } = await requireDashboardUser({
    allowStatus: ["onboarding", "suspended", "rejected"],
  });
  const [pending, unread] = await Promise.all([
    pendingOrderCount(tenantId),
    unreadNotificationCount(tenantId, user.id, roleKeys),
  ]);
  const terms = getVerticalTerms(selectStorefrontTemplate(tenant?.vertical as VerticalId));
  // New-order alerts ride the shell so they work on every page. Only for users
  // who may work orders, and only while the tenant is live — the feed endpoint
  // refuses a locked-out tenant anyway.
  const tenantLive = tenant?.status === "active" || tenant?.status === "trial";
  const orderAlerts = tenantLive && can(roleKeys, "orders:manage")
    ? {
        enabled: user.orderAlertsEnabled,
        // Minted from the session that already proved this tenant.
        realtime: tenantRealtimeConfig(tenantId),
        pushPublicKey: vapidPublicKey(),
      }
    : null;
  const items = dashboardNavItems(roleKeys, terms.catalogNoun.en, tenant?.country);

  return (
    <div className="min-h-screen flex bg-background text-foreground">
      <Sidebar items={items} restaurantName={tenant?.name ?? "Restaurant"} />
      <div className="flex-1 flex flex-col min-w-0">
        <Topbar
          userName={user.name}
          roleLabel={roleKeys[0] ?? "member"}
          pendingCount={pending}
          unreadNotifications={unread}
          orderAlerts={orderAlerts}
          items={items}
          restaurantName={tenant?.name ?? "Restaurant"}
        />
        <main className="flex-1 p-4 md:p-6 max-w-5xl w-full mx-auto">{children}</main>
      </div>
      <Toaster richColors position="top-right" />
    </div>
  );
}
