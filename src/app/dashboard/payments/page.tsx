import { requirePaymentsPermission } from "../payments-permission";
import { listAwaitingPaymentOrders } from "@/server/ordering/service";
import { canTransition } from "@/server/ordering/state-machine";
import { tenantRealtimeConfig } from "@/server/realtime/token";
import { confirmOrderPaymentAction, rejectOrderPaymentAction } from "./actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { RealtimeRefresh } from "@/components/dashboard/RealtimeRefresh";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";

/** Only http(s) URLs are ever safe to render as an href — a customer-supplied
 * `javascript:`/`data:` URL would be stored XSS if a merchant clicked it. This
 * mirrors the same check enforced at write-time in placeOrder. */
const SAFE_URL_RE = /^https?:\/\//i;

export default async function PaymentsQueuePage() {
  const ctx = await requirePaymentsPermission();
  const orders = await listAwaitingPaymentOrders(ctx.tenantId);
  return (
    <>
      {/* A shared work list: an order placed by a customer, or a colleague's
          confirmation, should reach this screen without a manual reload. */}
      <RealtimeRefresh config={tenantRealtimeConfig(ctx.tenantId)} types={["orders.changed"]} />
      <PageHeader
        eyebrow="Payments"
        title="Awaiting payment confirmation"
        description="Confirm you received the transfer, then the order proceeds. Fulfilled orders cannot be cancelled — uncollected payments on completed orders must be handled via manual write-off or refund adjustments."
      />
      {orders.length === 0 ? (
        <EmptyState title="Nothing awaiting confirmation" />
      ) : (
        <div className="space-y-3 max-w-3xl">
          {orders.map((o) => {
            const canCancel = canTransition(o.status, "cancelled", o.fulfillmentType);
            return (
              <Card key={o.id} className="p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="text-sm">
                  <div className="font-medium text-ink">#{o.orderNumber} · {o.customerName}</div>
                  <div className="text-muted-foreground">
                    {o.paymentMethod} · ref {o.paymentReference ?? "—"} · {Number(o.total).toFixed(2)} · <span className="capitalize">{o.status}</span>
                  </div>
                  {o.paymentProofTotal !== null && (
                    <div className="mt-1 rounded border border-status-danger-fg/30 bg-status-danger-fg/10 px-2 py-1 text-xs font-medium text-status-danger-fg">
                      Order edited after the proof was sent: proof for {Number(o.paymentProofTotal).toFixed(2)}, total now {Number(o.total).toFixed(2)}.
                    </div>
                  )}
                  {o.paymentProofUrl && SAFE_URL_RE.test(o.paymentProofUrl) && (
                    <a href={o.paymentProofUrl} target="_blank" rel="noreferrer" className="text-primary hover:underline">
                      View screenshot
                    </a>
                  )}
                </div>
                <div className="flex items-center gap-2">
                  <ToastForm
                    action={confirmOrderPaymentAction.bind(null, o.id)}
                    successMessage="Payment confirmed"
                    className="flex items-center gap-1.5"
                  >
                    {o.paymentProofTotal !== null && (
                      <label className="flex items-center gap-1 text-xs text-muted-foreground">
                        <input type="checkbox" name="reverifiedTotal" className="size-3.5" />
                        Transfer covers {Number(o.total).toFixed(2)}
                      </label>
                    )}
                    <SubmitButton size="sm">Confirm</SubmitButton>
                  </ToastForm>
                  {canCancel ? (
                    <ToastForm
                      action={rejectOrderPaymentAction.bind(null, o.id)}
                      successMessage="Payment rejected"
                      className="flex items-center gap-1.5"
                    >
                      <Input name="reason" placeholder="Reason" className="h-8 w-32" />
                      <SubmitButton size="sm" variant="outline">Reject</SubmitButton>
                    </ToastForm>
                  ) : (
                    <span
                      className="rounded bg-muted px-2.5 py-1 text-xs font-medium text-muted-foreground"
                      title={`Order #${o.orderNumber} is already ${o.status} and cannot be cancelled. Unpaid completed orders should be handled as a manual write-off.`}
                    >
                      Fulfilled ({o.status}) · Write-off
                    </span>
                  )}
                </div>
              </Card>
            );
          })}
        </div>
      )}
    </>
  );
}
