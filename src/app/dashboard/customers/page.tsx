import Link from "next/link";
import { requireCustomersPermission } from "../customers-permission";
import { getCapabilities, selectStorefrontTemplate, type VerticalId } from "@/server/verticals";
import { listCustomerDirectory, type DirectoryEntry } from "@/server/customers";
import { recordCustomerDirectoryView } from "@/server/audit/read-events";
import { actionAudit } from "@/server/audit/action-context";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Badge } from "@/components/ui/badge";
import { Card } from "@/components/ui/card";
import {
  Table, TableHeader, TableBody, TableRow, TableHead, TableCell,
} from "@/components/ui/table";
import { TradeApprovalForm } from "./TradeApprovalForm";
import { PHONE_CHECK_LABEL } from "./CustomerOrders";

const inputCls =
  "min-w-0 flex-1 rounded-lg border border-border bg-background px-2.5 py-1.5 text-sm text-ink placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

/** Where a row's name links: a registered customer by id, a guest by one of their orders. */
const detailHref = (e: DirectoryEntry) =>
  e.kind === "registered" ? `/dashboard/customers/${e.ref}` : `/dashboard/customers/guest/${e.ref}`;

export default async function CustomersPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  const ctx = await requireCustomersPermission();
  const sp = await searchParams;
  const first = (k: string) => {
    const v = sp[k];
    return Array.isArray(v) ? v[0] : v;
  };
  const q = (first("q") ?? "").trim();
  const directory = await listCustomerDirectory(ctx.tenantId, { search: q, page: Number(first("page")) });
  const { entries, total, page, pageSize, pageCount } = directory;
  // This page puts names, phone numbers and emails on screen: log that it was
  // viewed, and whether it was searched — never the search text itself.
  await recordCustomerDirectoryView(ctx.tenantId, { page, searched: q !== "", shown: entries.length }, await actionAudit(ctx));

  const caps = getCapabilities(selectStorefrontTemplate(ctx.tenant.vertical as VerticalId));
  const pageHref = (n: number) => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (n > 1) params.set("page", String(n));
    const qs = params.toString();
    return qs ? `/dashboard/customers?${qs}` : "/dashboard/customers";
  };
  const firstShown = total === 0 ? 0 : (page - 1) * pageSize + 1;

  return (
    <>
      <PageHeader
        eyebrow="People"
        title="Customers"
        description="Everyone who has ordered from you: customers with an account, and guests recognised by their phone number."
        action={<Link href="/dashboard/loyalty" className="text-sm font-medium text-primary hover:underline">Loyalty and store credit →</Link>}
      />
      <form method="get" role="search" className="mb-4 flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3">
        <input
          name="q" type="search" defaultValue={q} aria-label="Search customers"
          placeholder="Search by name, phone or email" className={inputCls}
        />
        <button type="submit" className="rounded-lg bg-primary px-4 py-1.5 text-sm font-semibold text-primary-foreground">
          Search
        </button>
        {q && <Link href="/dashboard/customers" className="text-sm text-muted-foreground hover:text-foreground">Clear</Link>}
      </form>

      {total === 0 ? (
        q ? (
          <EmptyState title="No one matches that search" description="Try part of a name, an email address, or a phone number in any format." />
        ) : (
          <EmptyState title="No customers yet" description="People who order from your storefront, WhatsApp or till will appear here." />
        )
      ) : (
        <>
          <Card className="p-0">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className="eyebrow">Customer</TableHead>
                  <TableHead className="eyebrow">Phone</TableHead>
                  <TableHead className="eyebrow">Email</TableHead>
                  <TableHead className="eyebrow text-right">Orders</TableHead>
                  <TableHead className="eyebrow text-right">Order value</TableHead>
                  <TableHead className="eyebrow">Last order</TableHead>
                  {caps.tradeAccounts && <TableHead className="eyebrow">Trade account</TableHead>}
                </TableRow>
              </TableHeader>
              <TableBody>
                {entries.map((e) => (
                  <TableRow key={`${e.kind}:${e.ref}`}>
                    <TableCell className="font-medium">
                      <div className="flex flex-wrap items-center gap-2">
                        <Link href={detailHref(e)} className="text-ink hover:underline">{e.name}</Link>
                        <Badge variant={e.kind === "registered" ? "secondary" : "outline"}>{e.kind === "registered" ? "Account" : "Guest"}</Badge>
                        {e.status === "disabled" && <Badge variant="destructive">Disabled</Badge>}
                      </div>
                    </TableCell>
                    <TableCell>
                      <div className="font-mono text-sm">{e.phone ?? "—"}</div>
                      {e.kind === "registered" && e.phone && e.phoneCheck !== "none" && (
                        <div className="text-xs text-muted-foreground">{PHONE_CHECK_LABEL[e.phoneCheck]}</div>
                      )}
                    </TableCell>
                    <TableCell>{e.email ?? "—"}</TableCell>
                    <TableCell className="text-right font-mono text-sm">{e.orderCount}</TableCell>
                    <TableCell className="text-right font-mono text-sm">{Number(e.orderValue).toFixed(2)}</TableCell>
                    <TableCell className="text-muted-foreground">{e.lastOrderAt ? e.lastOrderAt.toLocaleDateString() : "—"}</TableCell>
                    {caps.tradeAccounts && (
                      <TableCell>
                        {e.kind === "registered" ? (
                          <TradeApprovalForm
                            customerId={e.ref}
                            tradeApproved={e.tradeApproved}
                            tradeDiscountPercent={e.tradeDiscountPercent}
                          />
                        ) : "—"}
                      </TableCell>
                    )}
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
          <nav aria-label="Pagination" className="mt-4 flex flex-wrap items-center justify-between gap-3 text-sm text-muted-foreground">
            <span>
              {entries.length === 0
                ? `No customers on this page — ${total} in total`
                : `Showing ${firstShown}–${firstShown + entries.length - 1} of ${total}`}
            </span>
            <span className="flex items-center gap-3">
              {page > 1
                ? <Link href={pageHref(Math.min(page - 1, pageCount))} className="font-medium text-ink hover:underline">Previous</Link>
                : <span aria-disabled="true">Previous</span>}
              <span>Page {page} of {pageCount}</span>
              {page < pageCount
                ? <Link href={pageHref(page + 1)} className="font-medium text-ink hover:underline">Next</Link>
                : <span aria-disabled="true">Next</span>}
            </span>
          </nav>
        </>
      )}
    </>
  );
}
