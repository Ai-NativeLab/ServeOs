"use client";
import { useActionState } from "react";
import { Truck } from "lucide-react";
import { bulkSendToCourierAction, type BulkSendState } from "./courier-actions";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";

export type SendableRow = { id: string; orderNumber: number; customerName: string; total: string; status: string; area: string | null };

/**
 * The orders list's multi-select for couriers: shipped orders that can be sent
 * now, a courier, one button. Each order is sent on its own on the server;
 * the result lists what was sent and what was refused, and why.
 */
export function BulkSendPanel({ rows, couriers }: { rows: SendableRow[]; couriers: { code: string; name: string }[] }) {
  const [state, action, pending] = useActionState<BulkSendState, FormData>(bulkSendToCourierAction, null);
  if (rows.length === 0 && !state?.result) return null;
  return (
    <Card className="p-5 mb-6" data-testid="bulk-send">
      <h2 className="eyebrow text-primary mb-3 flex items-center gap-1.5"><Truck className="size-4" strokeWidth={1.5} />Ready to send to a courier</h2>
      {couriers.length === 0 ? (
        <p className="text-sm text-muted-foreground">Connect a courier in Settings → Couriers to send these orders.</p>
      ) : (
        <form action={action} className="space-y-3">
          <ul className="divide-y divide-border text-sm">
            {rows.map((r) => (
              <li key={r.id} className="flex items-center gap-3 py-1.5">
                <input type="checkbox" name="orderId" value={r.id} id={`send-${r.id}`} defaultChecked aria-label={`Select order #${r.orderNumber}`} />
                <label htmlFor={`send-${r.id}`} className="flex flex-1 flex-wrap justify-between gap-2">
                  <span>#{r.orderNumber} · {r.customerName}{r.area ? ` · ${r.area}` : ""} <span className="text-muted-foreground">({r.status})</span></span>
                  <span className="font-mono">{Number(r.total).toFixed(2)}</span>
                </label>
              </li>
            ))}
          </ul>
          <div className="flex flex-wrap items-center gap-2">
            <select name="courier" className="h-9 rounded-md border border-input bg-background px-2 text-sm" aria-label="Courier" defaultValue={couriers[0].code}>
              {couriers.map((c) => <option key={c.code} value={c.code}>{c.name}</option>)}
            </select>
            <Button type="submit" disabled={pending}>{pending ? "Sending…" : "Send selected to courier"}</Button>
          </div>
        </form>
      )}
      {state?.error && <p className="mt-3 text-sm text-status-danger-fg" role="alert">{state.error}</p>}
      {state?.result && (
        <div className="mt-3 text-sm space-y-1" role="status">
          <p>{state.result.sent.length} sent{state.result.refused.length ? `, ${state.result.refused.length} refused` : ""}{state.result.notAttempted.length ? `, ${state.result.notAttempted.length} not attempted` : ""}.</p>
          {state.result.sent.map((s) => <p key={s.orderId} className="text-muted-foreground">#{s.orderNumber} → {s.trackingNumber}</p>)}
          {state.result.refused.length > 0 && (
            <ul className="text-status-danger-fg">
              {state.result.refused.map((r) => <li key={r.orderId}>{r.orderNumber ? `#${r.orderNumber}: ` : ""}{r.reason}</li>)}
            </ul>
          )}
          {state.result.notAttempted.length > 0 && (
            <div data-testid="bulk-not-attempted">
              <p className="font-medium">{state.result.notAttempted.length} not sent — this batch ran out of time. Send them again:</p>
              <ul className="text-muted-foreground">
                {state.result.notAttempted.map((r) => <li key={r.orderId}>{r.orderNumber ? `#${r.orderNumber}` : r.orderId}</li>)}
              </ul>
            </div>
          )}
        </div>
      )}
    </Card>
  );
}
