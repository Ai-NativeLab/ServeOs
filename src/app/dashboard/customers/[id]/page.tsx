import Link from "next/link";
import { notFound } from "next/navigation";
import { ArrowLeft } from "lucide-react";
import { requireCustomersPermission } from "../../customers-permission";
import { getCapabilities, selectStorefrontTemplate, type VerticalId } from "@/server/verticals";
import { getRegisteredCustomerDetail } from "@/server/customers";
import { recordCustomerProfileView } from "@/server/audit/read-events";
import { actionAudit } from "@/server/audit/action-context";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import { CustomerOrdersTable, CustomerTotalsCards, PHONE_CHECK_LABEL } from "../CustomerOrders";
import { CustomerStatusForm } from "../CustomerStatusForm";
import { TradeApprovalForm } from "../TradeApprovalForm";

export default async function CustomerDetailPage({ params, searchParams }: {
  params: Promise<{ id: string }>;
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const { id } = await params;
  const pageParam = (await searchParams).page;
  const ctx = await requireCustomersPermission();
  const detail = await getRegisteredCustomerDetail(ctx.tenantId, id, { page: Number(Array.isArray(pageParam) ? pageParam[0] : pageParam) });
  if (!detail) notFound();
  // One customer's contact details and whole order history on one screen —
  // logged as a sensitive read, the way the order detail page logs its own.
  await recordCustomerProfileView(ctx.tenantId, { kind: "registered", ref: detail.customer.id }, await actionAudit(ctx));

  const { customer, orders, orderPage, totals, guestOrders, phoneCheck } = detail;
  const timezone = ctx.tenant.timezone ?? "Africa/Cairo";
  const caps = getCapabilities(selectStorefrontTemplate(ctx.tenant.vertical as VerticalId));

  return (
    <>
      <Link href="/dashboard/customers" className="mb-4 inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground">
        <ArrowLeft className="size-4" strokeWidth={1.5} /> Customers
      </Link>
      <PageHeader
        eyebrow="Customer"
        title={customer.name}
        action={(
          <div className="flex flex-wrap items-center gap-2">
            <Badge variant={customer.status === "active" ? "secondary" : "destructive"}>
              {customer.status === "active" ? "Active account" : "Disabled account"}
            </Badge>
            <CustomerStatusForm customerId={customer.id} name={customer.name} status={customer.status} />
          </div>
        )}
      />

      <div className="mb-4 grid gap-4 md:grid-cols-2">
        <Card className="p-5">
          <h2 className="eyebrow mb-3 text-primary">Contact</h2>
          <dl className="space-y-2 text-sm">
            <div className="flex flex-wrap items-center gap-2">
              <dt className="sr-only">Email</dt>
              <dd>{customer.email}</dd>
              <Badge variant="outline">{customer.emailVerifiedAt ? "Email confirmed" : "Email not confirmed"}</Badge>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <dt className="sr-only">Phone</dt>
              <dd className="font-mono">{customer.phone ?? "No phone number"}</dd>
              {customer.phone && <Badge variant="outline">{PHONE_CHECK_LABEL[phoneCheck]}</Badge>}
            </div>
            {customer.defaultAddressText && (
              <div>
                <dt className="text-xs text-muted-foreground">Default delivery address</dt>
                <dd>{customer.defaultAddressText}</dd>
              </div>
            )}
            <div className="text-muted-foreground">
              <dt className="sr-only">Joined</dt>
              <dd>Account created {customer.createdAt.toLocaleDateString()}</dd>
            </div>
          </dl>
        </Card>

        <Card className="p-5">
          <h2 className="eyebrow mb-3 text-primary">Also on record</h2>
          <div className="space-y-3 text-sm">
            {guestOrders.ref ? (
              <p>
                <Link href={`/dashboard/customers/guest/${guestOrders.ref}`} className="font-medium text-ink hover:underline">
                  {guestOrders.count} guest {guestOrders.count === 1 ? "order" : "orders"} with this phone number
                </Link>
                <span className="block text-xs text-muted-foreground">
                  Placed without signing in, so they are kept separate from this account&apos;s totals.
                </span>
              </p>
            ) : (
              <p className="text-muted-foreground">No guest orders were placed with this phone number.</p>
            )}
            {caps.tradeAccounts && (
              <div>
                <div className="mb-1 text-xs text-muted-foreground">Trade account</div>
                <TradeApprovalForm
                  customerId={customer.id}
                  tradeApproved={customer.tradeApproved}
                  tradeDiscountPercent={customer.tradeDiscountPercent}
                />
              </div>
            )}
          </div>
        </Card>
      </div>

      <CustomerTotalsCards totals={totals} timezone={timezone} />
      <h2 className="eyebrow mb-3 text-primary">Orders</h2>
      <CustomerOrdersTable
        orders={orders} totalCount={totals.orderCount} orderPage={orderPage}
        basePath={`/dashboard/customers/${customer.id}`} timezone={timezone}
      />
    </>
  );
}
