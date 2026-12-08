import { requireReportsPermission, canFinancialReports } from "../reports-permission";
import { getFunnelReport, parseFunnelRange, parseSourcePage, localToday, SOURCE_MIN_VISITS, type FunnelReport } from "@/server/funnel";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { formatMoney } from "@/lib/money";
import { ReportsNav } from "../ReportsNav";

const pct = (v: number | null) => (v === null ? "—" : `${(v * 100).toFixed(1)}%`);

/** G14: where shoppers drop off, and which campaign brings completed orders. */
export default async function FunnelPage({ searchParams }: { searchParams: Promise<{ from?: string; to?: string; sources?: string }> }) {
  const ctx = await requireReportsPermission();
  const params = await searchParams;
  const range = parseFunnelRange(params, localToday(ctx.tenant.timezone));
  const report = await getFunnelReport(ctx.tenantId, range, { sourcePage: parseSourcePage(params.sources) });
  const money = canFinancialReports(ctx);

  return (
    <>
      <PageHeader
        eyebrow="Insights"
        title="Funnel"
        description={`Storefront visits to completed orders, ${range.from} to ${range.to} (${ctx.tenant.timezone}). Web orders only.`}
        action={<ReportsNav current="/dashboard/analytics/funnel" days={30} />}
      />
      <form method="get" className="mb-4 flex flex-wrap items-end gap-2">
        <div className="grid gap-1"><Label htmlFor="from">From</Label><Input id="from" name="from" type="date" defaultValue={range.from} /></div>
        <div className="grid gap-1"><Label htmlFor="to">To</Label><Input id="to" name="to" type="date" defaultValue={range.to} /></div>
        <Button type="submit" variant="outline" size="sm">Show</Button>
      </form>
      <div className="grid gap-4">
        <FunnelSteps report={report} />
        <Card className="grid grid-cols-2 gap-4 p-5 sm:grid-cols-4" data-testid="funnel-kpis">
          <Kpi label="Conversion rate" value={pct(report.conversionRate)} hint="Sessions with an order ÷ visits" />
          <Kpi label="Orders placed" value={String(report.orders.placed)} hint="Web orders placed in the range" />
          <Kpi label="Delivered share" value={pct(report.orders.deliveredShare)} hint="Of those, now completed ÷ placed" />
          {money && <Kpi label="Net revenue" value={formatMoney(report.orders.netRevenue, report.currency)} hint="Completed orders: goods after discounts, excluding VAT and delivery, minus refunds" />}
        </Card>
        <SourcesTable report={report} money={money} />
        <ProductsTable report={report} />
        <DailyTable report={report} />
      </div>
    </>
  );
}

function Kpi({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="grid gap-0.5">
      <span className="text-xs text-muted-foreground">{label}</span>
      <span className="text-xl font-semibold tabular-nums">{value}</span>
      {hint && <span className="text-[11px] text-muted-foreground">{hint}</span>}
    </div>
  );
}

function FunnelSteps({ report }: { report: FunnelReport }) {
  const t = report.totals;
  const steps = [
    { label: "Visited", n: t.visits },
    { label: "Viewed a product", n: t.viewSessions },
    { label: "Added to cart", n: t.cartSessions },
    { label: "Started checkout", n: t.checkoutSessions },
    { label: "Placed an order", n: t.orderSessions },
  ];
  const top = Math.max(1, t.visits);
  return (
    <Card className="grid gap-2 p-5" data-testid="funnel-steps">
      <h2 className="font-semibold">Where shoppers drop off</h2>
      {steps.map((s, i) => {
        const prev = i === 0 ? null : steps[i - 1].n;
        return (
          <div key={s.label} className="grid grid-cols-[10rem_1fr_7rem] items-center gap-3 text-sm">
            <span>{s.label}</span>
            <div className="h-3 rounded bg-muted"><div className="h-3 rounded bg-primary" style={{ width: `${Math.min(100, (s.n / top) * 100)}%` }} /></div>
            <span className="tabular-nums">
              {s.n}{prev !== null && prev > 0 && <span className="text-muted-foreground"> · {pct(s.n / prev)}</span>}
            </span>
          </div>
        );
      })}
      <p className="text-xs text-muted-foreground">Sessions reaching each step; the percentage is of the step before.</p>
    </Card>
  );
}

function SourcesTable({ report, money }: { report: FunnelReport; money: boolean }) {
  const { page, pageSize, total } = report.sourcePage;
  const pages = Math.max(1, Math.ceil(total / pageSize));
  const link = (p: number) => `?${new URLSearchParams({ from: report.range.from, to: report.range.to, sources: String(p + 1) })}`;
  return (
    <Card className="p-5" data-testid="funnel-sources">
      <h2 className="mb-2 font-semibold">Sources and campaigns</h2>
      <p className="mb-2 text-xs text-muted-foreground">
        Sources and campaigns with no orders and fewer than {SOURCE_MIN_VISITS} visits are grouped as “other”.
      </p>
      {report.sources.length === 0 ? <p className="text-sm text-muted-foreground">No visits or orders in this range.</p> : (
        <Table>
          <TableHeader><TableRow>
            <TableHead>Source</TableHead><TableHead>Campaign</TableHead><TableHead className="text-right">Visits</TableHead>
            <TableHead className="text-right">Orders</TableHead><TableHead className="text-right">Completed</TableHead>
            <TableHead className="text-right">Delivered</TableHead>{money && <TableHead className="text-right">Net revenue</TableHead>}
          </TableRow></TableHeader>
          <TableBody>
            {report.sources.map((s) => (
              <TableRow key={`${s.source}|${s.campaign}`}>
                <TableCell>{s.source}</TableCell><TableCell>{s.campaign || "—"}</TableCell>
                <TableCell className="text-right tabular-nums">{s.visits}</TableCell>
                <TableCell className="text-right tabular-nums">{s.ordersPlaced}</TableCell>
                <TableCell className="text-right tabular-nums">{s.ordersCompleted}</TableCell>
                <TableCell className="text-right tabular-nums">{pct(s.deliveredShare)}</TableCell>
                {money && <TableCell className="text-right tabular-nums">{formatMoney(s.netRevenue, report.currency)}</TableCell>}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {pages > 1 && (
        <nav className="mt-3 flex items-center gap-3 text-sm" aria-label="Sources pages" data-testid="funnel-sources-pages">
          {page > 0 ? <a className="underline" href={link(page - 1)}>Previous</a> : <span className="text-muted-foreground">Previous</span>}
          <span className="tabular-nums">Page {page + 1} of {pages}</span>
          {page + 1 < pages ? <a className="underline" href={link(page + 1)}>Next</a> : <span className="text-muted-foreground">Next</span>}
        </nav>
      )}
    </Card>
  );
}

function ProductsTable({ report }: { report: FunnelReport }) {
  return (
    <Card className="p-5" data-testid="funnel-products">
      <h2 className="mb-2 font-semibold">Products</h2>
      {report.products.length === 0 ? <p className="text-sm text-muted-foreground">No product views or orders in this range.</p> : (
        <Table>
          <TableHeader><TableRow>
            <TableHead>Product</TableHead><TableHead className="text-right">Views</TableHead><TableHead className="text-right">Added to cart</TableHead>
            <TableHead className="text-right">Orders</TableHead><TableHead className="text-right">Units</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {report.products.map((p) => (
              <TableRow key={p.productId}>
                <TableCell>{p.name}</TableCell>
                <TableCell className="text-right tabular-nums">{p.views}</TableCell>
                <TableCell className="text-right tabular-nums">{p.addToCarts}</TableCell>
                <TableCell className="text-right tabular-nums">{p.orders}</TableCell>
                <TableCell className="text-right tabular-nums">{p.units}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  );
}

function DailyTable({ report }: { report: FunnelReport }) {
  return (
    <Card className="p-5" data-testid="funnel-daily">
      <h2 className="mb-2 font-semibold">By day</h2>
      <p className="mb-2 text-xs text-muted-foreground">
        A session counts on the day it started, even if it ran past midnight. Orders count on the day they were placed;
        “of which completed” are those orders now completed, the same figures as the totals above.
      </p>
      {report.days.length === 0 ? <p className="text-sm text-muted-foreground">No activity in this range.</p> : (
        <Table>
          <TableHeader><TableRow>
            <TableHead>Day</TableHead><TableHead className="text-right">Visits</TableHead><TableHead className="text-right">Product views</TableHead>
            <TableHead className="text-right">Add to cart</TableHead><TableHead className="text-right">Checkouts</TableHead>
            <TableHead className="text-right">Orders placed</TableHead><TableHead className="text-right">Of which completed</TableHead><TableHead className="text-right">Conversion</TableHead>
          </TableRow></TableHeader>
          <TableBody>
            {report.days.map((d) => (
              <TableRow key={d.day}>
                <TableCell>{d.day}</TableCell>
                <TableCell className="text-right tabular-nums">{d.visits}</TableCell>
                <TableCell className="text-right tabular-nums">{d.productViews}</TableCell>
                <TableCell className="text-right tabular-nums">{d.addToCarts}</TableCell>
                <TableCell className="text-right tabular-nums">{d.checkoutStarts}</TableCell>
                <TableCell className="text-right tabular-nums">{d.ordersPlaced}</TableCell>
                <TableCell className="text-right tabular-nums">{d.ordersCompleted}</TableCell>
                <TableCell className="text-right tabular-nums">{pct(d.visits > 0 ? d.orderSessions / d.visits : null)}</TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </Card>
  );
}
