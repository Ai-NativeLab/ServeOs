import Link from "next/link";
import { ArrowLeft, Bike, Clock, ShoppingBag, StickyNote } from "lucide-react";
import { requireOrdersPermission } from "../../orders-permission";
import { getOrder } from "@/server/ordering/service";
import { getOrderPromotions } from "@/server/promotions";
import { getSale } from "@/server/pos/sales-history";
import { nextStatuses } from "@/server/ordering/state-machine";
import type { OrderStatus } from "@/server/ordering/schema";
import { transitionOrderAction, markPaidAction } from "./actions";
import { RefundForm } from "./RefundForm";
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
import { findBlockedPhone, customerHistory, CUSTOMER_REFUSED_REASON, type HistoryBand } from "@/server/risk";
import { blockPhoneAction, unblockPhoneAction } from "../../settings/protection/actions";

const BAND_LABEL: Record<HistoryBand, string> = { new: "New", good: "Good", mixed: "Mixed", poor: "Poor" };
const BAND_CLASS: Record<HistoryBand, string> = {
  new: "bg-muted text-muted-foreground",
  good: "bg-status-ready/10 text-status-ready-fg",
  mixed: "bg-status-pending/10 text-status-pending-fg",
  poor: "bg-status-danger/10 text-status-danger-fg",
};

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
  // Coupons and offers on this order (#225): which applied, by what code, and
  // how much each took off each line.
  const orderPromotions = await getOrderPromotions(tenantId, id);
  // A staff/manager/owner viewing another party's order detail exposes customer
  // PII — log that it was viewed (the storefront's own-order view does not qualify).
  await recordCustomerPiiView(tenantId, id, await actionAudit(ctx));
  const sale = await getSale(tenantId, id);
  const tenant = await getTenantById(tenantId);
  // #165: an offline payment awaiting verification blocks HAND-OVER. Hide the
  // release targets and say why; cancel/reject stay available so a blocked
  // order is never stuck.
  const releaseBlocked = order.paymentStatus === "pending_verification";
  const RELEASE_TARGETS: OrderStatus[] = ["ready", "out_for_delivery", "completed"];
  const actions = releaseBlocked
    ? nextStatuses(order.status, order.fulfillmentType).filter((to) => !RELEASE_TARGETS.includes(to))
    : nextStatuses(order.status, order.fulfillmentType);
  const advance = actions.filter((to) => to !== "cancelled" && to !== "rejected");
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

  // Order protection (G6, #236): the number's block state, and Block/Unblock
  // for the people who manage customers. Not for a POS walk-in sale.
  const shopperOrder = order.channel !== "pos";
  const blocked = shopperOrder ? await findBlockedPhone(tenantId, order.customerPhone) : null;
  const canBlock = shopperOrder && can(ctx.roleKeys, "customers:manage");
  // This number's history at this store only (spec §7), this order excluded.
  const history = shopperOrder ? await customerHistory(tenantId, order.customerPhone, { excludeOrderId: order.id }) : null;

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
            <div className="flex flex-wrap items-center gap-2">
              <span className="font-mono">{order.customerPhone}</span>
              {blocked && <span className="rounded-full bg-status-danger/10 px-2 py-0.5 text-xs font-medium text-status-danger-fg" data-testid="phone-blocked">Blocked</span>}
              {canBlock && (blocked ? (
                <ConfirmActionButton
                  action={unblockPhoneAction.bind(null, blocked.id, order.id)}
                  label="Unblock" variant="outline" size="sm"
                  title="Unblock this number?" description="Orders from this number will be accepted again."
                  confirmLabel="Unblock" successMessage="Number unblocked"
                />
              ) : (
                <ToastForm action={blockPhoneAction} successMessage="Number blocked">
                  <input type="hidden" name="phone" value={order.customerPhone} />
                  <input type="hidden" name="orderId" value={order.id} />
                  <SubmitButton variant="outline" size="sm">Block this number</SubmitButton>
                </ToastForm>
              ))}
            </div>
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
            {order.checkoutAnswers && order.checkoutAnswers.length > 0 && (
              <dl className="mt-2 grid gap-1 rounded-lg border border-border p-2.5" data-testid="checkout-answers">
                <dt className="eyebrow text-muted-foreground">Checkout details</dt>
                {order.checkoutAnswers.map((a) => (
                  <dd key={a.key} className="flex flex-wrap justify-between gap-x-3">
                    <span className="text-muted-foreground">{a.labelEn}</span>
                    <span className="font-medium text-ink" dir="auto">{a.value}</span>
                  </dd>
                ))}
              </dl>
            )}
            {order.notes && (
              <div className="flex items-start gap-1.5 text-muted-foreground">
                <StickyNote className="size-4 mt-0.5" strokeWidth={1.5} />{order.notes}
              </div>
            )}
            {history && (
              <div className="mt-2 grid gap-1 rounded-lg border border-border p-2.5" data-testid="customer-history">
                <div className="flex items-center justify-between gap-2">
                  <span className="eyebrow text-muted-foreground">History at this store</span>
                  <span className={cn("rounded-full px-2 py-0.5 text-xs font-medium", BAND_CLASS[history.band])}>{BAND_LABEL[history.band]}</span>
                </div>
                <div className="font-medium text-ink">
                  {history.completed + history.refused === 0
                    ? (history.placed === 0 ? "First order from this number" : "No finished orders yet")
                    : `Completed ${history.completed} of ${history.completed + history.refused} past orders`}
                </div>
                <div className="text-xs text-muted-foreground">
                  {history.placed} placed · {history.completed} completed · {history.refused} refused · {history.cancelled} cancelled · {history.open} open
                </div>
                <div className="text-xs text-muted-foreground">Refused = the customer refused the order after it was confirmed. Your own rejections and cancellations count as cancelled.</div>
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
            {orderPromotions.length > 0 && (
              <div className="border-t pt-2 mt-2 space-y-1.5" data-testid="order-promotions">
                <div className="eyebrow text-muted-foreground">Coupons &amp; offers</div>
                {orderPromotions.map((p) => (
                  <div key={p.id}>
                    <div className="flex justify-between gap-2 text-status-ready-fg">
                      <span>
                        {p.nameEn}{p.code && <span className="ms-1.5 font-mono text-xs">{p.code}</span>}
                        {p.overLimit && <span className="ms-1.5 text-xs text-status-danger-fg">over limit (offline sale)</span>}
                      </span>
                      <span className="font-mono">−{(Number(p.lineDiscount) + Number(p.deliveryDiscount)).toFixed(2)}</span>
                    </div>
                    {p.lines.map((l) => (
                      <div key={l.orderItemId} className="flex justify-between gap-2 ps-3 text-xs text-muted-foreground">
                        <span>{order.items.find((it) => it.id === l.orderItemId)?.nameEn ?? "Item"}</span>
                        <span className="font-mono">−{Number(l.amount).toFixed(2)}</span>
                      </div>
                    ))}
                    {Number(p.deliveryDiscount) > 0 && (
                      <div className="flex justify-between gap-2 ps-3 text-xs text-muted-foreground">
                        <span>Delivery fee waived</span>
                        <span className="font-mono">−{Number(p.deliveryDiscount).toFixed(2)}</span>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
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
            Resolve the payment in the <Link href="/dashboard/payments" className="underline">payments queue</Link> before handing over.
          </span>
        )}
        {order.paymentStatus === "unpaid" && (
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
        {/* The shopper refused a confirmed order (G6 review fix): only this
            counts as "refused" in the number's history, never the store's own
            cancellation or rejection. */}
        {danger.includes("cancelled") && order.status !== "pending" && order.channel !== "pos" && (
          <ConfirmActionButton
            action={transitionOrderAction.bind(null, id, "cancelled", CUSTOMER_REFUSED_REASON)}
            label="Customer refused"
            title="The customer refused this order?"
            description="The order will be cancelled and counted as refused in this number's history at your store. This can't be undone."
            successMessage="Order cancelled: customer refused"
          />
        )}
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

      {canRefund && netPaidRemaining > 0.001 && order.status !== "cancelled" && order.status !== "rejected" && (
        <RefundForm
          orderId={id}
          items={sale.items.map((i) => ({ id: i.id, nameEn: i.nameEn, quantity: i.quantity, lineTotal: i.lineTotal }))}
          priorLineQtys={priorLineQtys}
          netPaidRemaining={netPaidRemaining}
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
