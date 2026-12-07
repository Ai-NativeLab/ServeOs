import Link from "next/link";
import { ArrowLeft, Bike, Clock, ShoppingBag, StickyNote, Truck } from "lucide-react";
import { requireOrdersPermission } from "../../orders-permission";
import { getOrder } from "@/server/ordering/service";
import { getSale } from "@/server/pos/sales-history";
import { nextStatuses } from "@/server/ordering/state-machine";
import type { OrderStatus } from "@/server/ordering/schema";
import { transitionOrderAction, markPaidAction, markPaidCourierWillNotCollectAction } from "./actions";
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
import { transitionLabel } from "@/lib/fulfillment";
import { formatDayTime } from "@/lib/datetime";
import { getTenantById } from "@/server/tenancy";
import { isFiscalEnabled } from "@/server/fiscal/enqueue";
import { getSaleFiscalStatus } from "@/server/fiscal/read-model";
import { refundOwedFor } from "@/server/shipping/couriers/returns";
import { getOrderShipment, SENDABLE_STATUSES } from "@/server/shipping/couriers/send";
import { listCourierAccounts, COURIER_NAMES } from "@/server/shipping/couriers";
import { sendToCourierAction, cancelShipmentAction, cancelShipmentLocallyAction } from "./courier-actions";


/**
 * Server Actions on this page include sending to a courier — up to two courier
 * calls at a 15 s timeout each — so the page declares its own limit rather
 * than the platform default (S6 review item 5). A send killed mid-way is still
 * recoverable: its pending booking is resolved by the courier worker.
 */
export const maxDuration = 60;

export default async function OrderDetailPage({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  const ctx = await requireOrdersPermission();
  const tenantId = ctx.tenantId;
  const order = await getOrder(tenantId, id);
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
  // S6: a prepaid online order the courier returned has no tender rows; its
  // refundable base is the order total (mirrors `issueRefund`'s ceiling).
  const returnedPrepaid = sale.tenders.length === 0 && order.status === "returned" && order.paymentStatus === "paid";
  const paidBase = returnedPrepaid ? Number(order.total) : sale.tenders.reduce((s, t) => s + Number(t.amount), 0);
  const netPaidRemaining = Math.round(
    (paidBase - sale.refunds.reduce((s, r) => s + r.payments.reduce((x, p) => x + Number(p.amount), 0), 0)) * 100,
  ) / 100;
  const refundOwed = refundOwedFor(order);
  // S6 courier card: only for shipped orders.
  const shipment = order.fulfillmentType === "shipping" ? await getOrderShipment(tenantId, id) : null;
  const activeShipment = shipment?.state === "active" ? shipment : null;
  const pendingShipment = shipment?.state === "pending" ? shipment : null;
  const canSend = order.fulfillmentType === "shipping" && !activeShipment && !pendingShipment
    && (SENDABLE_STATUSES as readonly string[]).includes(order.status)
    && (order.paymentStatus === "unpaid" || order.paymentStatus === "paid");
  const courierAccounts = canSend || activeShipment ? await listCourierAccounts(tenantId) : [];
  // The shipment's courier account was disconnected: ServeOS cannot reach the
  // booking any more, so the only way out is a local cancel the merchant
  // confirms they also make at the courier (review item 1).
  const courierGone = activeShipment ? !courierAccounts.some((a) => a.courier === activeShipment.courier) : false;
  // Review item 6: the courier is to collect cash on delivery for this order.
  const courierCollects = (activeShipment ?? pendingShipment) && Number((activeShipment ?? pendingShipment)!.codAmount) > 0
    && ["confirmed", "preparing", "ready", "awaiting_pickup", "in_delivery"].includes(order.status)
    ? Number((activeShipment ?? pendingShipment)!.codAmount).toFixed(2) : null;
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
        action={<StatusBadge status={order.status} fulfillmentType={order.fulfillmentType} />}
      />

      <div className="grid gap-4 md:grid-cols-2 mb-4">
        <Card className="p-5">
          <h2 className="eyebrow text-primary mb-3">Customer</h2>
          <div className="text-sm space-y-1.5">
            <div className="font-medium text-ink">{order.customerName}</div>
            <div className="font-mono">{order.customerPhone}</div>
            <div className="flex items-center gap-1.5 text-muted-foreground">
              {order.fulfillmentType === "shipping"
                ? <><Truck className="size-4 shrink-0" strokeWidth={1.5} />Shipping — {order.shippingZoneNameSnapshot ?? ""}{order.deliveryAddressText ? `: ${order.deliveryAddressText}` : ""}{order.shippingEtaMaxDays ? ` · ${order.shippingEtaMinDays}–${order.shippingEtaMaxDays} days` : ""}</>
                : order.fulfillmentType === "delivery"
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
            </div>
          </div>
        </Card>
      </div>

      <div className="flex flex-wrap gap-2 mb-6">
        {advance.map((to, i) => (
          <ToastForm key={to} action={transitionOrderAction.bind(null, id, to, undefined)} successMessage={`Order marked ${to.replace(/_/g, " ")}`}>
            <SubmitButton variant={i === 0 ? "default" : "outline"}>{transitionLabel(to, order.fulfillmentType)}</SubmitButton>
          </ToastForm>
        ))}
        {releaseBlocked && (
          <span className="self-center rounded-md border border-status-danger-fg/30 bg-status-danger-fg/10 px-3 py-1.5 text-xs font-medium text-status-danger-fg">
            Resolve the payment in the <Link href="/dashboard/payments" className="underline">payments queue</Link> before handing over.
          </span>
        )}
        {order.paymentStatus === "unpaid" && !courierCollects && (
          <ToastForm action={markPaidAction.bind(null, id)} successMessage="Order marked paid">
            <SubmitButton variant="outline">Mark paid</SubmitButton>
          </ToastForm>
        )}
        {order.paymentStatus === "unpaid" && courierCollects && (
          <ConfirmActionButton
            action={markPaidCourierWillNotCollectAction.bind(null, id)}
            label="Mark paid"
            variant="outline"
            title="The courier is set to collect this cash"
            description={`The courier will collect ${courierCollects} at the door. Mark this order paid only after removing or changing the cash on delivery with the courier — otherwise the customer pays twice.`}
            confirmLabel="The courier will not collect it — mark paid"
            successMessage="Order marked paid"
          />
        )}
        {danger.map((to) => (
          <ConfirmActionButton
            key={to}
            action={transitionOrderAction.bind(null, id, to, "Cancelled by staff")}
            label={transitionLabel(to, order.fulfillmentType)}
            title={`${transitionLabel(to, order.fulfillmentType)}?`}
            description="The customer's order will be stopped. This can't be undone."
            successMessage={`Order ${to}`}
          />
        ))}
      </div>

      {(activeShipment || pendingShipment || canSend) && (
        <Card className="p-5 mb-4" data-testid="courier-card">
          <h2 className="eyebrow text-primary mb-3">Courier</h2>
          {activeShipment ? (
            <div className="text-sm space-y-1.5">
              <div>
                {COURIER_NAMES[activeShipment.courier]} · tracking <span className="font-mono" data-testid="tracking-number">{activeShipment.trackingNumber}</span>
                {activeShipment.trackingUrl && (
                  <> · <a href={activeShipment.trackingUrl} target="_blank" rel="noopener noreferrer" className="underline">track</a></>
                )}
              </div>
              <div className="text-muted-foreground">
                Courier status: <span className="font-mono">{activeShipment.courierStatusText ?? activeShipment.courierStatus ?? "—"}</span>
                {activeShipment.milestone === null && activeShipment.courierStatus && " (shown as the courier reported it)"}
                {activeShipment.courierStatusAt && ` · ${activeShipment.courierStatusAt.toLocaleString()}`}
              </div>
              <div>Cash on delivery: <span className="font-mono">{Number(activeShipment.codAmount).toFixed(2)}</span>
                {activeShipment.codCollected === true && " · collected by the courier"}
                {activeShipment.codCollected === false && " · not collected"}
              </div>
              <div className="flex flex-wrap gap-2 pt-1">
                <a href={`/dashboard/orders/${id}/label`} target="_blank" rel="noopener" className="inline-flex h-8 items-center rounded-md border border-input px-3 text-sm font-medium hover:bg-muted">Print label</a>
                {order.status === "awaiting_pickup" && courierGone && (
                  <ConfirmActionButton
                    action={cancelShipmentLocallyAction.bind(null, id)}
                    label="Cancel here only"
                    size="sm"
                    variant="ghost"
                    title={`${COURIER_NAMES[activeShipment.courier]} is disconnected`}
                    description={`ServeOS can no longer reach this booking. Cancelling here closes the shipment and cancels the order (its stock comes back), but you must ALSO cancel shipment ${activeShipment.trackingNumber} in ${COURIER_NAMES[activeShipment.courier]}'s own dashboard, or the courier may still collect the parcel.`}
                    confirmLabel="I will cancel it at the courier too"
                    successMessage="Shipment closed and order cancelled"
                  />
                )}
                {order.status === "awaiting_pickup" && !courierGone && (
                  <ConfirmActionButton
                    action={cancelShipmentAction.bind(null, id)}
                    label="Cancel shipment and order"
                    size="sm"
                    variant="ghost"
                    title="Cancel the courier shipment and the order?"
                    description="The courier booking is cancelled first, then the order; its stock comes back."
                    successMessage="Shipment and order cancelled"
                  />
                )}
              </div>
            </div>
          ) : pendingShipment ? (
            <p className="text-sm text-muted-foreground" data-testid="courier-pending">
              A booking with {COURIER_NAMES[pendingShipment.courier]} is waiting for the courier&apos;s confirmation. If it is not confirmed, ServeOS cancels any booking the courier made within the hour; you can then send this order again.
            </p>
          ) : courierAccounts.length === 0 ? (
            <p className="text-sm text-muted-foreground">Connect a courier in <Link href="/dashboard/settings/couriers" className="underline">Settings → Couriers</Link> to send this order.</p>
          ) : (
            <ToastForm action={sendToCourierAction.bind(null, id)} successMessage="Sent to the courier" className="flex flex-wrap items-center gap-2">
              <select name="courier" aria-label="Courier" className="h-9 rounded-md border border-input bg-background px-2 text-sm" defaultValue={courierAccounts[0].courier}>
                {courierAccounts.map((a) => <option key={a.courier} value={a.courier}>{a.name}</option>)}
              </select>
              <SubmitButton>Send to courier</SubmitButton>
              <span className="text-xs text-muted-foreground">
                Cash on delivery: {order.paymentStatus === "paid" ? "0.00 (paid in advance)" : Number(order.total).toFixed(2)}
              </span>
            </ToastForm>
          )}
        </Card>
      )}

      {order.status === "returned" && (
        <Card className="p-5 mb-4 border-status-danger-fg/30" data-testid="returned-notice">
          <h2 className="eyebrow text-status-danger-fg mb-2">Returned by the courier</h2>
          <p className="text-sm">
            The stock is back in inventory.{" "}
            {refundOwed
              ? <>This order was paid in advance: <strong>refund owed {refundOwed}</strong>. Send the money back to the customer, then record it below (leave Restock unticked — the stock already came back).</>
              : order.paymentStatus === "unpaid"
              ? "No cash was collected, and the order is excluded from revenue."
              : `Payment: ${order.paymentStatus}.`}
          </p>
        </Card>
      )}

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
