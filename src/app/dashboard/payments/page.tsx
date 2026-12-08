import Link from "next/link";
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
import { resolveProofViews } from "./proof-view";
import { amountToVerify } from "./amount-to-verify";

export default async function PaymentsQueuePage() {
  const ctx = await requirePaymentsPermission();
  const orders = await listAwaitingPaymentOrders(ctx.tenantId);
  // Receipts are private objects. Each one is signed here, for this page view,
  // after the payments permission check above — the signed URL expires in
  // minutes and is the only form in which a receipt ever leaves storage.
  const proofs = await resolveProofViews(ctx.tenantId, orders);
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
      <p className="mb-4 text-sm">
        <Link href="/dashboard/payments/outside-till" className="text-primary hover:underline">Balances collected outside the till, by day →</Link>
      </p>
      {orders.length === 0 ? (
        <EmptyState title="Nothing awaiting confirmation" />
      ) : (
        <div className="space-y-3 max-w-3xl">
          {orders.map((o) => {
            const canCancel = canTransition(o.status, "cancelled", o.fulfillmentType);
            const proof = proofs.get(o.id) ?? { kind: "none" as const };
            const amount = amountToVerify(o);
            return (
              <Card key={o.id} className="p-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-start gap-3 text-sm">
                {proof.kind === "image" && (
                  <a
                    href={proof.url}
                    target="_blank"
                    rel="noreferrer"
                    title="Open the receipt full size"
                    className="block flex-none overflow-hidden rounded-lg border border-border bg-muted"
                  >
                    {/* eslint-disable-next-line @next/next/no-img-element -- a short-lived signed URL; the optimizer must not cache it */}
                    <img
                      src={proof.url}
                      alt={`Payment receipt for order #${o.orderNumber}`}
                      loading="lazy"
                      referrerPolicy="no-referrer"
                      className="h-56 w-40 object-contain"
                    />
                  </a>
                )}
                <div>
                  <div className="font-medium text-ink">#{o.orderNumber} · {o.customerName}</div>
                  <div className="text-muted-foreground">
                    {o.paymentMethod} · ref {o.paymentReference ?? "—"} · <span className="capitalize">{o.status}</span>
                  </div>
                  {/* #232 review: the amount this transfer must show — the deposit on a deposit order, never the whole total. */}
                  <div className="text-ink" data-testid="amount-to-verify">
                    {amount.label}: <span className="font-mono font-semibold">{amount.due}</span>
                    {amount.context && <span className="text-muted-foreground"> ({amount.context})</span>}
                  </div>
                  {(proof.kind === "image" || proof.kind === "link") && (
                    <a href={proof.url} target="_blank" rel="noreferrer" className="text-primary hover:underline">
                      {proof.kind === "image" ? "Open receipt full size" : "View screenshot"}
                    </a>
                  )}
                  {proof.kind === "unavailable" && (
                    <div className="text-xs text-amber-700">A receipt is attached but could not be loaded — refresh to try again.</div>
                  )}
                  {proof.kind === "none" && (
                    <div className="text-xs text-muted-foreground">No screenshot attached — check the reference against your account.</div>
                  )}
                </div>
                </div>
                <div className="flex items-center gap-2">
                  <ToastForm action={confirmOrderPaymentAction.bind(null, o.id)} successMessage="Payment confirmed">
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
