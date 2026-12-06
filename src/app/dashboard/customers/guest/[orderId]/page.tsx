import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { requireCustomersPermission } from "../../../customers-permission";
import { getGuestCustomerDetail } from "@/server/customers";
import { recordCustomerProfileView } from "@/server/audit/read-events";
import { actionAudit } from "@/server/audit/action-context";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { CustomerOrdersTable, CustomerTotalsCards } from "../../CustomerOrders";

/**
 * A guest's history: every order placed without an account under one phone
 * number. The page is addressed by one of those orders, never by the number,
 * so the number stays out of URLs, browser history and access logs.
 */
export default async function GuestCustomerPage({ params, searchParams }: {
  params: Promise<{ orderId: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { orderId } = await params;
  const pageParam = (await searchParams).page;
  const ctx = await requireCustomersPermission();
  const detail = await getGuestCustomerDetail(ctx.tenantId, orderId, { page: Number(Array.isArray(pageParam) ? pageParam[0] : pageParam) });
  if (!detail) notFound();
  await recordCustomerProfileView(ctx.tenantId, { kind: "guest", ref: orderId }, await actionAudit(ctx));

  const { guest, orders, orderPage, totals, account } = detail;
  const timezone = ctx.tenant.timezone ?? "Africa/Cairo";

  return (
    <>
      <Link href="/dashboard/customers" className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" strokeWidth={1.5} /> Customers
      </Link>
      <PageHeader eyebrow="Customer" title={guest.name} action={<Badge variant="outline">Guest — no account</Badge>} />

      <Card className="mb-4 p-5">
        <h2 className="eyebrow mb-3 text-primary">Contact</h2>
        <div className="space-y-2 text-sm">
          <div className="font-mono">{guest.phone}</div>
          <p className="text-muted-foreground">
            First ordered {guest.firstSeenAt.toLocaleDateString()}. Orders are grouped by this phone number; the name is the one used on the most recent order.
          </p>
          {account && (
            <p>
              <Link href={`/dashboard/customers/${account.id}`} className="font-medium text-ink hover:underline">
                {account.name} has an account with this phone number
              </Link>
            </p>
          )}
        </div>
      </Card>

      <CustomerTotalsCards totals={totals} timezone={timezone} />
      <h2 className="eyebrow mb-3 text-primary">Orders</h2>
      <CustomerOrdersTable
        orders={orders} totalCount={totals.orderCount} orderPage={orderPage}
        basePath={`/dashboard/customers/guest/${orderId}`} timezone={timezone}
      />
    </>
  );
}
