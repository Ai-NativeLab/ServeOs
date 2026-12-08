import Link from "next/link";
import { requirePaymentsPermission } from "../../payments-permission";
import { listCollectedOutsideTill } from "@/server/payments/deposits";
import { formatDayTime } from "@/lib/datetime";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

const VIA_LABEL: Record<string, string> = {
  courier: "Collected by courier", bank_transfer: "Bank transfer", card_terminal: "Card terminal", other: "Other",
};

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

function todayIn(timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(new Date());
}

/**
 * #232 review: the daily "collected outside the till" report. Every balance
 * recorded on the dashboard (courier, transfer, card terminal, other) — money
 * that is in no shift and no X/Z report, so this is where it is reconciled.
 */
export default async function CollectedOutsideTillPage({ searchParams }: { searchParams: Promise<{ day?: string }> }) {
  const ctx = await requirePaymentsPermission();
  const timeZone = ctx.tenant.timezone ?? "Africa/Cairo";
  const { day: dayParam } = await searchParams;
  const day = dayParam && DAY_RE.test(dayParam) ? dayParam : todayIn(timeZone);
  const rows = await listCollectedOutsideTill(ctx.tenantId, day, timeZone);
  const total = rows.reduce((n, r) => n + Math.round(Number(r.amount) * 100), 0) / 100;

  return (
    <>
      <PageHeader
        eyebrow="Payments"
        title="Collected outside the till"
        description="Balances recorded on the dashboard — by a courier, by bank transfer, on a card terminal or otherwise. None of this is in a till shift or its X/Z report: check each one against its reference."
      />
      <form method="get" className="mb-4 flex items-end gap-2">
        <label className="grid gap-1.5 text-sm">
          Day
          <Input type="date" name="day" defaultValue={day} className="h-9 w-44" />
        </label>
        <button type="submit" className="h-9 rounded-md border border-input px-3 text-sm">Show</button>
      </form>
      {rows.length === 0 ? (
        <EmptyState title="Nothing collected outside the till on this day" />
      ) : (
        <Card className="max-w-4xl p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Time</TableHead>
                <TableHead>Order</TableHead>
                <TableHead>How</TableHead>
                <TableHead>Reference</TableHead>
                <TableHead>Recorded by</TableHead>
                <TableHead className="text-right">Amount</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.tenderId}>
                  <TableCell>{formatDayTime(r.recordedAt, timeZone)}</TableCell>
                  <TableCell><Link href={`/dashboard/orders/${r.orderId}`} className="font-mono underline">#{r.orderNumber}</Link></TableCell>
                  <TableCell>{VIA_LABEL[r.collectedVia] ?? r.collectedVia}</TableCell>
                  <TableCell>{r.reference ?? "—"}</TableCell>
                  <TableCell>{r.recordedBy ?? "—"}</TableCell>
                  <TableCell className="text-right font-mono">{Number(r.amount).toFixed(2)}</TableCell>
                </TableRow>
              ))}
              <TableRow>
                <TableCell colSpan={5} className="font-medium">Total ({rows.length})</TableCell>
                <TableCell className="text-right font-mono font-semibold">{total.toFixed(2)}</TableCell>
              </TableRow>
            </TableBody>
          </Table>
        </Card>
      )}
    </>
  );
}
