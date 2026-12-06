import { requireDashboardUser } from "@/server/auth/dashboard-context";
import { pendingOrderCount } from "@/server/ordering/service";
import { unreadNotificationCount } from "@/server/notifications/service";
import { getVerticalTerms, selectStorefrontTemplate, type VerticalId } from "@/server/verticals";
import { dashboardNavItems } from "@/components/dashboard/nav-items";
import { Sidebar } from "@/components/dashboard/Sidebar";
import { Topbar } from "@/components/dashboard/Topbar";
import { Toaster } from "@/components/ui/sonner";
import { PlanNotices } from "@/components/dashboard/PlanNotices";
import { getPlanNotices, type PlanNotice } from "@/server/entitlements";

/** The upgrade prompt must never take the dashboard down with it: a tenant with
 *  no subscription row at all simply has no notices. */
async function planNotices(tenantId: string): Promise<PlanNotice[]> {
  try {
    return await getPlanNotices(tenantId);
  } catch {
    return [];
  }
}

export default async function DashboardLayout({ children }: { children: React.ReactNode }) {
  // The shell lets blocked statuses through so it can render the lockout
  // screen for them; enforcement then happens per page via
  // requireDashboardUser()/`*-permission.ts` wrappers (default-deny). INVARIANT:
  // every dashboard page must carry its own gate — an unguarded new page is
  // reachable by suspended tenants. See the invariant note on requireDashboardUser.
  const { user, tenantId, tenant, roleKeys } = await requireDashboardUser({
    allowStatus: ["onboarding", "suspended", "rejected"],
  });
  const [pending, unread, notices] = await Promise.all([
    pendingOrderCount(tenantId),
    unreadNotificationCount(tenantId, user.id, roleKeys),
    planNotices(tenantId),
  ]);
  const terms = getVerticalTerms(selectStorefrontTemplate(tenant?.vertical as VerticalId));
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
          items={items}
          restaurantName={tenant?.name ?? "Restaurant"}
        />
        <main className="flex-1 p-4 md:p-6 max-w-5xl w-full mx-auto">
          <PlanNotices notices={notices} />
          {children}
        </main>
      </div>
      <Toaster richColors position="top-right" />
    </div>
  );
}
