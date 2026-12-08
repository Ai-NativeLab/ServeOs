import Link from "next/link";
import { ArrowLeft, Bike, Clock, ShoppingBag, StickyNote } from "lucide-react";
import { requireOrdersPermission } from "../../orders-permission";
import { getOrder } from "@/server/ordering/service";
import { getSale } from "@/server/pos/sales-history";
import { nextStatuses } from "@/server/ordering/state-machine";
import type { OrderStatus } from "@/server/ordering/schema";
import { transitionOrderAction, markPaidAction, recordBalanceAction } from "./actions";
import { randomUUID } from "node:crypto";
import { balanceDue } from "@/lib/deposit";
import { depositRefundSplit } from "@/server/payments/deposits";
import { RefundForm } from "./RefundForm";
import { amountToVerify } from "../../payments/amount-to-verify";
import { orderRefundsViaGateway, listUnsettledGatewayRefunds } from "@/server/payments/gateway/refunds";
import { resolveGatewayRefundAction } from "./refund-actions";
import { B2bInvoiceForm } from "./B2bInvoiceForm";
import { can } from "@/server/rbac/authorize";
import { recordCustomerPiiView } from "@/server/audit/read-events";
import { actionAudit } from "@/server/audit/action-context";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { StatusBadge } from "@/components/dashboard/StatusBadge";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { cn } from "@/lib/utils";
import { formatDayTime } from "@/lib/datetime";
import { getTenantById } from "@/server/tenancy";
import { isFiscalEnabled } from "@/server/fiscal/enqueue";
import { getSaleFiscalStatus } from "@/server/fiscal/read-model";

const STATUS_LABEL: Record<string, string> = {
  confirmed: "Confirm", preparing: "Start preparing", ready: "Mark ready",
  out_for_delivery: "Out for delivery", completed: "Complete",
  cancelled: "Cancel order", rejected: "Reject order",
};

export default async function OrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireOrdersPermission();
  const tenantId = ctx.tenantId;
  const order = await getOrder(tenantId, id);
  // A staff/manager/owner viewing another party's order detail exposes customer
  // PII — log that it was viewed (the storefront's own-order view does not qualify).
  await recordCustomerPiiView(tenantId, id, await actionAudit(ctx));
  const sale = await getSale(tenantId, id);
  // #49: an online-paid order is refunded back through the store's gateway.
  const onlineRefund = await orderRefundsViaGateway(tenantId, id);
  // #49 review: gateway refunds whose outcome is not settled yet block further refunds — say so, and let the owner settle them.
  const unsettledRefunds = onlineRefund ? await listUnsettledGatewayRefunds(tenantId, id) : [];
  const canResolveRefunds = can(ctx.roleKeys, "payments:manage");
  const tenant = await getTenantById(tenantId);
  // #165: an offline payment awaiting verification blocks HAND-OVER. Hide the
  // release targets and say why; cancel/reject stay available so a blocked
  // order is never stuck.
  const releaseBlocked = order.paymentStatus === "pending_verification";
  const toVerify = amountToVerify(order);
  const RELEASE_TARGETS: OrderStatus[] = ["ready", "out_for_delivery", "completed"];
  const actions = releaseBlocked
    ? nextStatuses(order.status, order.fulfillmentType).filter((to) => !RELEASE_TARGETS.includes(to))
    : nextStatuses(order.status, order.fulfillmentType);
  // #232: a deposit order's balance — recorded below; until then it cannot be completed.
  const depositBalance = order.depositAmount !== null ? balanceDue(order.total, sale.tenders.map((t) => t.amount)) : null;
  const balanceOpen = depositBalance !== null && order.paymentStatus === "partially_paid" && order.status !== "cancelled" && order.status !== "rejected";
  const depositSplit = order.depositAmount !== null ? await depositRefundSplit(tenantId, id) : null;
  const advance = actions.filter((to) => to !== "cancelled" && to !== "rejected" && !(balanceOpen && to === "completed"));
  const danger = actions.filter((to) => to === "cancelled" || to === "rejected");
  const netPaidRemaining = Math.round(
    (sale.tenders.reduce((s, t) => s + Number(t.amount), 0) -
      sale.refunds.reduce((s, r) => s + r.payments.reduce((x, p) => x + Number(p.amount), 0), 0)) * 100,
  ) / 100;
  const priorLineQtys = sale.refunds.flatMap((r) =>
    r.lines.map((l) => ({ orderItemId: l.orderItemId, quantity: l.quantity })),
  );
  const canRefund = can(ctx.roleKeys, "pos:refund");
  // Same shape as `canRefund`: this page hosts actions from several domains, and
  // each is gated by its OWN permission rather than by the page's. `fiscal:manage`
  // is owner-only — deliberately narrower than the orders screen itself.
  //
  // Fiscal-gated too — `isFiscalEnabled` (country EG AND ETA activation
  // `active`): offering the button to any other tenant would only earn a 409.
  // `requestB2bInvoice` enforces every one of these rules itself; this gate is
  // the affordance, so the form is not offered where it can only be refused:
  //   - only a PAID sale is invoiced (unpaid / pending_verification refused);
  //   - one sale, one document family: a sale that already has a LIVE fiscal
  //     document (a receipt or an invoice, anything not rejected) cannot take
  //     an invoice. `getSaleFiscalStatus` reads both families, newest live row
  //     first. The one permitted switch — a REJECTED receipt with no correction
  //     queued — keeps the form, matching the ladder.
  const fiscalEnabled =
    can(ctx.roleKeys, "fiscal:manage") && tenant?.country === "EG" && (await isFiscalEnabled(tenantId));
  const saleFiscal = fiscalEnabled ? await getSaleFiscalStatus(tenantId, id) : null;
  const canInvoice =
    fiscalEnabled &&
    order.status !== "cancelled" &&
    order.status !== "rejected" &&
    order.paymentStatus !== "unpaid" &&
    order.paymentStatus !== "pending_verification" &&
    (saleFiscal === null || (saleFiscal.docType === "e_receipt" && saleFiscal.status === "rejected"));

  return (
    <>
      <Link href="/dashboard/orders" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4">
        <ArrowLeft className="size-4" strokeWidth={1.5} /> Orders
      </Link>
      <PageHeader
        eyebrow="Order"
        title={`#${order.orderNumber}`}
        action={<StatusBadge status={order.status} />}
      />

      <div className="grid gap-4 md:grid-cols-2 mb-4">
        <Card className="p-5">
          <h2 className="eyebrow text-primary mb-3">Customer</h2>
          <div className="text-sm space-y-1.5">
            <div className="font-medium text-ink">{order.customerName}</div>
            <div className="font-mono">{order.customerPhone}</div>
            <div className="flex items-center gap-1.5 text-muted-foreground">
              {order.fulfillmentType === "delivery"
                ? <><Bike className="size-4" strokeWidth={1.5} />Delivery — {order.deliveryAreaNameSnapshot ?? ""}{order.deliveryAddressText ? `, ${order.deliveryAddressText}` : ""}</>
                : <><ShoppingBag className="size-4" strokeWidth={1.5} />Pickup</>}
            </div>
            {order.scheduledFor && (
              <div className="flex items-center gap-2 text-sm font-medium text-ink">
                <Clock className="size-4" strokeWidth={1.5} />
                Scheduled — {formatDayTime(order.scheduledFor, tenant?.timezone ?? "Africa/Cairo")}
              </div>
            )}
            <div>
              Cash ·{" "}
              <span className={cn("font-medium", order.paymentStatus === "paid" ? "text-status-ready-fg" : "text-status-danger-fg")}>
                {order.paymentStatus}
              </span>
              {releaseBlocked && (
                <span className="ml-2 inline-flex items-center rounded-full border border-status-danger-fg/30 bg-status-danger-fg/10 px-2 py-0.5 text-xs font-semibold text-status-danger-fg">
                  ⚠ Payment unverified — hand-over blocked
                </span>
              )}
            </div>
            {order.notes && (
              <div className="flex items-start gap-1.5 text-muted-foreground">
                <StickyNote className="size-4 mt-0.5" strokeWidth={1.5} />{order.notes}
              </div>
            )}
          </div>
        </Card>

        <Card className="p-5">
          <h2 className="eyebrow text-primary mb-3">Items</h2>
          <div className="text-sm space-y-1.5">
            {order.items.map((it) => (
              <div key={it.id} className="flex justify-between gap-2">
                <span>
                  {it.quantity}× {it.nameEn}
                  {it.selectedModifiers.length > 0 && (
                    <span className="text-muted-foreground"> ({it.selectedModifiers.map((m) => m.optionNameEn).join(", ")})</span>
                  )}
                </span>
                <span className="font-mono">{Number(it.lineTotal).toFixed(2)}</span>
              </div>
            ))}
            <div className="border-t pt-2 mt-2 space-y-1 text-muted-foreground">
              <div className="flex justify-between"><span>Subtotal</span><span className="font-mono">{Number(order.subtotal).toFixed(2)}</span></div>
              <div className="flex justify-between"><span>VAT</span><span className="font-mono">{Number(order.vatAmount).toFixed(2)}</span></div>
              {order.serviceChargeAmount != null && Number(order.serviceChargeAmount) > 0 && (
                <div className="flex justify-between"><span>Service charge</span><span className="font-mono">{Number(order.serviceChargeAmount).toFixed(2)}</span></div>
              )}
              <div className="flex justify-between"><span>Delivery</span><span className="font-mono">{Number(order.deliveryFee).toFixed(2)}</span></div>
              <div className="flex justify-between items-baseline text-ink pt-1">
                <span className="font-medium">Total</span>
                <span className="font-display text-xl font-bold">{Number(order.total).toFixed(2)}</span>
              </div>
              {order.depositAmount !== null && depositBalance !== null && (
                <>
                  <div className="flex justify-between"><span>Deposit ({order.paymentStatus === "unpaid" || order.paymentStatus === "pending_verification" ? "not confirmed yet" : "paid"})</span><span className="font-mono">{Number(order.depositAmount).toFixed(2)}</span></div>
                  <div className="flex justify-between font-medium text-ink">
                    <span>Balance due on {order.fulfillmentType === "delivery" ? "delivery" : "pickup"}</span>
                    <span className="font-mono">{Number(depositBalance).toFixed(2)}</span>
                  </div>
                </>
              )}
            </div>
          </div>
        </Card>
      </div>

      <div className="flex flex-wrap gap-2 mb-6">
        {advance.map((to, i) => (
          <ToastForm key={to} action={transitionOrderAction.bind(null, id, to, undefined)} successMessage={`Order marked ${to.replace(/_/g, " ")}`}>
            <SubmitButton variant={i === 0 ? "default" : "outline"}>{STATUS_LABEL[to] ?? to.replace(/_/g, " ")}</SubmitButton>
          </ToastForm>
        ))}
        {releaseBlocked && (
          <span className="self-center rounded-md border border-status-danger-fg/30 bg-status-danger-fg/10 px-3 py-1.5 text-xs font-medium text-status-danger-fg">
            Resolve the payment in the <Link href="/dashboard/payments" className="underline">payments queue</Link> before handing over
            {" "}({toVerify.label.toLowerCase()}: {toVerify.due}{toVerify.context ? `, ${toVerify.context}` : ""}).
          </span>
        )}
        {balanceOpen && (
          <ToastForm action={recordBalanceAction.bind(null, id)} successMessage="Balance recorded — order paid" className="flex flex-wrap items-center gap-2">
            <input type="hidden" name="clientPaymentId" value={`dash:${randomUUID()}`} />
            {/* #232 review: money recorded here is OUTSIDE the till (no shift, no X/Z) — never plain cash. Counter cash is taken at the till. */}
            <select name="collectedVia" defaultValue="courier" aria-label="Balance collected" className="h-9 rounded-md border border-input bg-transparent px-2 text-sm">
              <option value="courier">Collected by courier</option>
              <option value="bank_transfer">Bank transfer</option>
              <option value="card_terminal">Card terminal</option>
              <option value="other">Other</option>
            </select>
            <input name="reference" required placeholder="Reference (courier, transfer or slip no.)" className="h-9 w-64 rounded-md border border-input bg-transparent px-2 text-sm" />
            <SubmitButton>Record balance {Number(depositBalance).toFixed(2)}</SubmitButton>
            <span className="w-full text-xs text-muted-foreground">Cash at the counter? Take it at the till so it is in the shift. Balances recorded here appear in the <Link href="/dashboard/payments/outside-till" className="underline">collected outside the till</Link> report.</span>
          </ToastForm>
        )}
        {order.paymentStatus === "unpaid" && order.depositAmount === null && (
          <ToastForm action={markPaidAction.bind(null, id)} successMessage="Order marked paid">
            <SubmitButton variant="outline">Mark paid</SubmitButton>
          </ToastForm>
        )}
        {danger.map((to) => (
          <ConfirmActionButton
            key={to}
            action={transitionOrderAction.bind(null, id, to, "Cancelled by staff")}
            label={STATUS_LABEL[to] ?? to}
            title={`${STATUS_LABEL[to] ?? to}?`}
            description="The customer's order will be stopped. This can't be undone."
            successMessage={`Order ${to}`}
          />
        ))}
      </div>

      <div className="grid gap-4 md:grid-cols-2 mb-4">
        {sale.tenders.length > 0 && (
          <Card className="p-5">
            <h2 className="eyebrow text-primary mb-3">Payments</h2>
            <div className="text-sm space-y-1.5">
              {sale.tenders.map((t) => (
                <div key={t.id} className="flex justify-between gap-2">
                  <span className="uppercase text-ink">
                    {t.method}
                    {Number(t.tipAmount) > 0 && <span className="text-muted-foreground"> + tip {Number(t.tipAmount).toFixed(2)}</span>}
                  </span>
                  <span className="font-mono">{Number(t.amount).toFixed(2)}</span>
                </div>
              ))}
              <div className="flex justify-between border-t pt-1.5 text-muted-foreground">
                <span>Still refundable</span>
                <span className="font-mono">{netPaidRemaining.toFixed(2)}</span>
              </div>
            </div>
          </Card>
        )}

        {sale.refunds.length > 0 && (
          <Card className="p-5">
            <h2 className="eyebrow text-primary mb-3">Refunds</h2>
            <div className="space-y-3">
              {sale.refunds.map((r) => (
                <div key={r.id} className="rounded-lg border border-border bg-background p-3 text-sm">
                  <div className="flex items-center justify-between gap-2">
                    <span className="font-medium capitalize text-ink">
                      {r.kind} refund · {r.reasonCode.replace(/_/g, " ")}
                    </span>
                    <span className="font-mono font-semibold text-status-danger-fg">−{Number(r.totalAmount).toFixed(2)}</span>
                  </div>
                  <p className="text-xs text-muted-foreground">
                    {new Date(r.createdAt).toLocaleString()}
                    {r.authorizedByUserId ? " · manager-approved" : ""}
                    {r.reasonText ? ` · ${r.reasonText}` : ""}
                  </p>
                  {r.lines.length > 0 && (
                    <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                      {r.lines.map((l) => (
                        <li key={l.id}>
                          {l.quantity}× {sale.items.find((i) => i.id === l.orderItemId)?.nameEn ?? l.orderItemId}
                          {l.restock ? " · restocked" : ""}
                        </li>
                      ))}
                    </ul>
                  )}
                  <ul className="mt-1 space-y-0.5 text-xs text-muted-foreground">
                    {r.payments.map((p) => (
                      <li key={p.id} className="flex justify-between gap-2">
                        <span className="uppercase">{p.method}</span>
                        <span className="font-mono">{Number(p.amount).toFixed(2)}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </div>
          </Card>
        )}
      </div>

      {unsettledRefunds.length > 0 && (
        <Card className="mb-4 border-amber-500/40 bg-amber-500/10 p-4" data-testid="unsettled-gateway-refunds">
          <h2 className="eyebrow text-amber-800 dark:text-amber-200">Refund outcome not confirmed</h2>
          {unsettledRefunds.map((a) => (
            <div key={a.id} className="mt-2 text-sm">
              <p>
                {a.kind === "void" ? "Void" : "Refund"} of <span className="font-mono">{Number(a.amount).toFixed(2)}</span>{" "}
                {a.status === "unknown"
                  ? "— Paymob did not answer, so it may or may not have gone through. ServeOS checks with Paymob every 15 minutes; until it is settled, no other refund can be made on this order."
                  : "— confirmed by Paymob but not recorded yet. Submit the same refund again to finish recording it."}
              </p>
              {a.status === "unknown" && canResolveRefunds && (
                <div className="mt-2 flex flex-wrap gap-2">
                  <ToastForm action={resolveGatewayRefundAction} successMessage="Recorded as refunded">
                    <input type="hidden" name="orderId" value={id} />
                    <input type="hidden" name="attemptId" value={a.id} />
                    <input type="hidden" name="outcome" value="refunded" />
                    <SubmitButton size="sm" variant="outline">Paymob shows it refunded</SubmitButton>
                  </ToastForm>
                  <ToastForm action={resolveGatewayRefundAction} successMessage="Released — you can refund again">
                    <input type="hidden" name="orderId" value={id} />
                    <input type="hidden" name="attemptId" value={a.id} />
                    <input type="hidden" name="outcome" value="not_refunded" />
                    <SubmitButton size="sm" variant="outline">Paymob shows no refund</SubmitButton>
                  </ToastForm>
                </div>
              )}
            </div>
          ))}
        </Card>
      )}

      {/* #49 review: a cancelled/rejected order paid online still holds the customer's money — it stays refundable through the gateway. */}
      {/* #232: a deposit order is refunded once it is cancelled or fully paid — never while it is going ahead on its deposit. */}
      {canRefund && netPaidRemaining > 0.001 && !balanceOpen && ((order.status !== "cancelled" && order.status !== "rejected") || onlineRefund || order.depositAmount !== null) && (
        <RefundForm
          orderId={id}
          items={sale.items.map((i) => ({ id: i.id, nameEn: i.nameEn, quantity: i.quantity, lineTotal: i.lineTotal }))}
          priorLineQtys={priorLineQtys}
          netPaidRemaining={netPaidRemaining}
          onlineMethod={onlineRefund?.method ?? null}
          voidable={onlineRefund?.method === "card" && sale.refunds.length === 0 && order.depositAmount === null}
          depositSplit={depositSplit}
        />
      )}

      {canInvoice && <B2bInvoiceForm orderId={id} />}

      <h2 className="eyebrow text-primary mb-2 mt-6">History</h2>
      <ul className="text-sm text-muted-foreground space-y-1">
        {order.events.map((e) => (
          <li key={e.id} className="flex gap-2">
            <span className="font-mono text-xs pt-0.5">{new Date(e.createdAt).toLocaleString()}</span>
            <span>{e.fromStatus ? `${e.fromStatus} → ` : ""}{e.toStatus}{e.reason ? ` (${e.reason})` : ""}</span>
          </li>
        ))}
      </ul>
    </>
  );
}
