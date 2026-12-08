import Link from "next/link";
import { requireReconciliationPermission } from "../reconciliation-permission";
import { recordFinancialView } from "@/server/audit/read-events";
import { actionAudit } from "@/server/audit/action-context";
import {
  currentRunForDay, listRecentRuns, listRunsForDay, tenantToday, formatMinor,
  type CashDrawerTotals, type OrderTenderTotals, type SettlementTotals, type ReconciliationException,
} from "@/server/reconciliation";
import { formatDayTime } from "@/lib/datetime";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { closeDayAction, resolveExceptionAction, runReconciliationAction } from "./actions";
import { EXCEPTION_LABELS, LAYER_LABELS, LAYER_STATUS_LABELS } from "./labels";

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

type Totals = { orderTender: OrderTenderTotals; cashDrawer: CashDrawerTotals; settlement: SettlementTotals; varianceToleranceMinor: number };

const m = (minor: number | null | undefined) => (minor === null || minor === undefined ? "—" : formatMinor(minor));

/**
 * Transaction reconciliation (#50): one business day's daily close — the
 * totals by channel and method, every exception with links, resolve each with
 * a note, close the day. `reconciliation:manage` (owner and manager).
 */
export default async function ReconciliationPage({ searchParams }: { searchParams: Promise<{ day?: string }> }) {
  const ctx = await requireReconciliationPermission();
  const { yesterday, timeZone } = await tenantToday(ctx.tenantId);
  const { day: dayParam } = await searchParams;
  const day = dayParam && DAY_RE.test(dayParam) ? dayParam : yesterday;
  const [current, history, recent] = await Promise.all([
    currentRunForDay(ctx.tenantId, day),
    listRunsForDay(ctx.tenantId, day),
    listRecentRuns(ctx.tenantId),
  ]);
  // A reconciliation is a money-bearing report: its viewing is audited.
  await recordFinancialView(ctx.tenantId, await actionAudit(ctx));

  const dayClosed = history.some((r) => r.status === "closed");
  const run = current?.run ?? null;
  const exceptions = current?.exceptions ?? [];
  const unresolved = exceptions.filter((e) => !e.resolvedAt).length;
  const totals = run ? (run.totals as unknown as Totals) : null;

  return (
    <>
      <PageHeader
        eyebrow="Payments"
        title="Reconciliation"
        description={`Does what we recorded match what we received? Orders against their tenders, each drawer against its count, and the gateway's payouts against online payments — for one business day in ${timeZone}.`}
      />

      <div className="mb-6 flex flex-wrap items-end gap-3">
        <form method="get" className="flex items-end gap-2">
          <label className="grid gap-1.5 text-sm">
            Business day
            <Input type="date" name="day" defaultValue={day} className="h-9 w-44" />
          </label>
          <button type="submit" className="h-9 rounded-md border border-input px-3 text-sm">Show</button>
        </form>
        <ToastForm
          action={runReconciliationAction.bind(null, day)}
          successMessage={dayClosed ? "Correction run created" : "Reconciliation run"}
          className="flex items-end gap-2"
        >
          {dayClosed ? <Input name="reason" required placeholder="Why correct a closed day?" className="h-9 w-64" /> : null}
          <SubmitButton size="sm" variant={run ? "outline" : "default"}>
            {dayClosed ? "Run a correction" : run ? "Run again" : "Run reconciliation"}
          </SubmitButton>
        </ToastForm>
        {recent.length ? (
          <div className="flex flex-wrap gap-1.5 text-xs">
            {[...new Map(recent.map((r) => [r.businessDate, r])).values()].slice(0, 7).map((r) => (
              <Link key={r.id} href={`/dashboard/reconciliation?day=${r.businessDate}`} className="rounded border px-2 py-1 font-mono">
                {r.businessDate} {r.status === "closed" ? "✓" : ""}
              </Link>
            ))}
          </div>
        ) : null}
      </div>

      {!run || !totals ? (
        <EmptyState title={`No reconciliation for ${day} yet`} description="It runs on its own within the hour after the day ends, or run it now." />
      ) : (
        <>
          <Card className="mb-4 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="text-sm">
                <div className="font-medium">
                  {run.kind === "correction" ? "Correction" : "Daily close"} · {run.status === "closed" ? "Closed" : run.provisional ? "Provisional (day not over)" : "Open for review"}
                </div>
                <div className="text-muted-foreground">
                  Run {formatDayTime(run.createdAt, timeZone)}{run.runByUserId ? "" : " by the schedule"}
                  {run.correctionReason ? ` · reason: ${run.correctionReason}` : ""}
                </div>
                {run.status === "closed" && run.closedAt ? (
                  <div className="text-muted-foreground">
                    Closed {formatDayTime(run.closedAt, timeZone)} · anchored in the audit chain at #{run.auditSeq} · digest <span className="font-mono">{run.digest?.slice(0, 16)}…</span>
                  </div>
                ) : null}
              </div>
              {run.status === "open" ? (
                <ToastForm action={closeDayAction.bind(null, run.id)} successMessage="Day closed">
                  <SubmitButton size="sm" disabled={unresolved > 0 || run.provisional}>
                    {unresolved > 0 ? `Close the day (${unresolved} to resolve)` : "Close the day"}
                  </SubmitButton>
                </ToastForm>
              ) : null}
            </div>
            <div className="mt-4 grid gap-3 sm:grid-cols-3">
              {(["order_tender", "cash_drawer", "settlement"] as const).map((layer) => (
                <div key={layer} className="rounded border p-3 text-sm">
                  <div className="eyebrow text-primary">{LAYER_LABELS[layer]}</div>
                  <div className="mt-1 font-medium">{LAYER_STATUS_LABELS[run.layerStatus[layer]] ?? run.layerStatus[layer]}</div>
                  <div className="text-muted-foreground">{exceptions.filter((e) => e.layer === layer).length} exception(s)</div>
                </div>
              ))}
            </div>
          </Card>

          <div className="mb-4 grid gap-4 lg:grid-cols-2">
            <Card className="p-5">
              <h2 className="eyebrow text-primary mb-3">Money taken and refunded</h2>
              <MoneyTable totals={totals.orderTender} />
              <dl className="mt-3 grid grid-cols-2 gap-1 text-sm">
                <dt className="text-muted-foreground">Balances due (deposit orders, open tabs)</dt>
                <dd className="text-right font-mono">{totals.orderTender.balanceDue.count} · {m(totals.orderTender.balanceDue.minor)}</dd>
                <dt className="text-muted-foreground">Paid by status, no tender recorded (web cash / offline proof)</dt>
                <dd className="text-right font-mono">{totals.orderTender.paidWithoutTenderRecord.count} · {m(totals.orderTender.paidWithoutTenderRecord.minor)}</dd>
                <dt className="text-muted-foreground">Collected outside the till (dashboard balances)</dt>
                <dd className="text-right font-mono">
                  <Link href={`/dashboard/payments/outside-till?day=${day}`} className="underline">{totals.cashDrawer.outsideTill.count} · {m(totals.cashDrawer.outsideTill.minor)}</Link>
                </dd>
                <dt className="text-muted-foreground">Cash refunded outside a drawer</dt>
                <dd className="text-right font-mono">{totals.cashDrawer.outsideTill.cashRefundsWithoutShift.count} · {m(totals.cashDrawer.outsideTill.cashRefundsWithoutShift.minor)}</dd>
              </dl>
            </Card>

            <Card className="p-5">
              <h2 className="eyebrow text-primary mb-3">Settlement</h2>
              <dl className="grid grid-cols-2 gap-1 text-sm">
                <dt className="text-muted-foreground">Provider</dt><dd className="text-right">{totals.settlement.provider ?? "None connected"}{totals.settlement.reason ? ` (${totals.settlement.reason.replaceAll("_", " ")})` : ""}</dd>
                <dt className="text-muted-foreground">Payout lines matched / not</dt><dd className="text-right font-mono">{run.matchedLines} / {run.unmatchedLines}</dd>
                <dt className="text-muted-foreground">Gross · fees · net</dt><dd className="text-right font-mono">{m(totals.settlement.grossMinor)} · {m(run.feesMinor)} · {m(totals.settlement.netMinor)}</dd>
                <dt className="text-muted-foreground">Online payments awaiting payout</dt><dd className="text-right font-mono">{totals.settlement.awaitingSettlement.count} · {m(totals.settlement.awaitingSettlement.minor)}</dd>
              </dl>
            </Card>
          </div>

          <Card className="mb-4 p-0">
            <div className="px-5 pt-5"><h2 className="eyebrow text-primary">Drawers closed this day</h2></div>
            {totals.cashDrawer.shifts.length === 0 ? (
              <p className="p-5 text-sm text-muted-foreground">No drawer closed on this day.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>Shift</TableHead>
                    <TableHead className="text-right">Float</TableHead>
                    <TableHead className="text-right">Cash sales</TableHead>
                    <TableHead className="text-right">Refunds</TableHead>
                    <TableHead className="text-right">In / out / drops</TableHead>
                    <TableHead className="text-right">Expected</TableHead>
                    <TableHead className="text-right">Counted</TableHead>
                    <TableHead className="text-right">Variance</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {totals.cashDrawer.shifts.map((s) => (
                    <TableRow key={s.shiftId}>
                      <TableCell className="font-mono text-xs" title={s.shiftId}>
                        {formatDayTime(new Date(s.closedAt), timeZone)}
                        {s.posExpectedMinor !== null ? <div className="text-muted-foreground">till expected {m(s.posExpectedMinor)} (without refunds)</div> : null}
                      </TableCell>
                      <TableCell className="text-right font-mono">{m(s.openingFloatMinor)}</TableCell>
                      <TableCell className="text-right font-mono">{m(s.cashTendersMinor)}</TableCell>
                      <TableCell className="text-right font-mono">{m(s.cashRefundsMinor)}</TableCell>
                      <TableCell className="text-right font-mono">{m(s.payInsMinor)} / {m(s.payOutsMinor)} / {m(s.safeDropsMinor)}</TableCell>
                      <TableCell className="text-right font-mono">{m(s.expectedMinor)}</TableCell>
                      <TableCell className="text-right font-mono">{m(s.countedMinor)}</TableCell>
                      <TableCell className={`text-right font-mono ${s.flagged ? "text-destructive font-semibold" : ""}`}>{m(s.varianceMinor)}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Card>

          <Card className="p-0">
            <div className="px-5 pt-5">
              <h2 className="eyebrow text-primary">Exceptions ({exceptions.length}, {unresolved} unresolved)</h2>
            </div>
            {exceptions.length === 0 ? (
              <p className="p-5 text-sm text-muted-foreground">Everything ties out.</p>
            ) : (
              <Table>
                <TableHeader>
                  <TableRow>
                    <TableHead>What</TableHead>
                    <TableHead>Links</TableHead>
                    <TableHead className="text-right">Expected</TableHead>
                    <TableHead className="text-right">Actual</TableHead>
                    <TableHead className="text-right">Difference</TableHead>
                    <TableHead>Resolution</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {exceptions.map((e) => (
                    <TableRow key={e.id}>
                      <TableCell>
                        <div className="font-medium">{EXCEPTION_LABELS[e.type] ?? e.type}</div>
                        <div className="text-xs text-muted-foreground">{LAYER_LABELS[e.layer]}</div>
                      </TableCell>
                      <TableCell className="text-xs"><ExceptionLinks e={e} /></TableCell>
                      <TableCell className="text-right font-mono">{m(e.expectedMinor)}</TableCell>
                      <TableCell className="text-right font-mono">{m(e.actualMinor)}</TableCell>
                      <TableCell className="text-right font-mono">{m(e.amountMinor)}</TableCell>
                      <TableCell className="min-w-64">
                        {e.resolvedAt ? (
                          <div className="text-sm">
                            {e.resolutionNote}
                            <div className="text-xs text-muted-foreground">{formatDayTime(e.resolvedAt, timeZone)}{e.carriedFromExceptionId ? " · carried from an earlier run" : ""}</div>
                          </div>
                        ) : run.status === "open" ? (
                          <ToastForm action={resolveExceptionAction.bind(null, e.id)} successMessage="Resolved" className="flex items-center gap-1.5">
                            <Input name="note" required maxLength={2000} placeholder="What happened?" className="h-8" />
                            <SubmitButton size="sm" variant="outline">Resolve</SubmitButton>
                          </ToastForm>
                        ) : (
                          <span className="text-xs text-muted-foreground">Unresolved</span>
                        )}
                      </TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            )}
          </Card>
        </>
      )}
    </>
  );
}

function MoneyTable({ totals }: { totals: OrderTenderTotals }) {
  const channels = [...new Set([...Object.keys(totals.payments), ...Object.keys(totals.refunds)])].sort();
  if (!channels.length) return <p className="text-sm text-muted-foreground">No money taken or refunded on this day.</p>;
  return (
    <Table>
      <TableHeader>
        <TableRow>
          <TableHead>Channel</TableHead>
          <TableHead>Method</TableHead>
          <TableHead className="text-right">Taken</TableHead>
          <TableHead className="text-right">Refunded</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {channels.flatMap((c) => {
          const methods = [...new Set([...Object.keys(totals.payments[c] ?? {}), ...Object.keys(totals.refunds[c] ?? {})])].sort();
          return methods.map((method) => (
            <TableRow key={`${c}-${method}`}>
              <TableCell>{c}</TableCell>
              <TableCell>{method}</TableCell>
              <TableCell className="text-right font-mono">{m(totals.payments[c]?.[method] ?? 0)}</TableCell>
              <TableCell className="text-right font-mono">{m(totals.refunds[c]?.[method] ?? 0)}</TableCell>
            </TableRow>
          ));
        })}
        {Object.entries(totals.net).sort().map(([method, minor]) => (
          <TableRow key={`net-${method}`}>
            <TableCell className="font-medium">Net</TableCell>
            <TableCell>{method}</TableCell>
            <TableCell colSpan={2} className="text-right font-mono font-semibold">{m(minor)}</TableCell>
          </TableRow>
        ))}
      </TableBody>
    </Table>
  );
}

function ExceptionLinks({ e }: { e: ReconciliationException }) {
  const detail = e.detail as Record<string, unknown>;
  const orderIds = Array.isArray(detail.orderIds) ? (detail.orderIds as string[]) : e.orderId ? [e.orderId] : [];
  return (
    <div className="grid gap-0.5">
      {[...new Set(orderIds)].map((id) => (
        <Link key={id} href={`/dashboard/orders/${id}`} className="underline">Order {String(detail.orderNumber ?? id.slice(0, 8))}</Link>
      ))}
      {e.orderPaymentId ? <span className="font-mono" title={e.orderPaymentId}>payment {e.orderPaymentId.slice(0, 8)}</span> : null}
      {e.refundId ? <span className="font-mono" title={e.refundId}>refund {e.refundId.slice(0, 8)}</span> : null}
      {e.shiftId ? <span className="font-mono" title={e.shiftId}>shift {e.shiftId.slice(0, 8)}</span> : null}
      {typeof detail.processorTxnId === "string" ? <span className="font-mono">txn {detail.processorTxnId}</span> : null}
      {e.settlementLineId ? <span className="font-mono" title={e.settlementLineId}>payout line {e.settlementLineId.slice(0, 8)}</span> : null}
    </div>
  );
}
