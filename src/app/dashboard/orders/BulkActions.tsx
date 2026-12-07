"use client";
import { useMemo, useState, useTransition } from "react";
import { toast } from "sonner";
import type { OrderListRow } from "@/server/ordering/search";
import type { OrderStatus } from "@/server/ordering/schema";
import type { BulkTransitionResult } from "@/server/ordering/bulk";
import { nextStatuses } from "@/server/ordering/state-machine";
import { toastMessageFor } from "@/lib/errors-client";
import { Button } from "@/components/ui/button";
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from "@/components/ui/dialog";
import { bulkTransitionAction } from "./actions";

const ACTION_LABEL: Record<OrderStatus, string> = {
  pending: "Pending", confirmed: "Confirm", preparing: "Start preparing", ready: "Mark ready",
  out_for_delivery: "Out for delivery", completed: "Complete", cancelled: "Cancel orders", rejected: "Reject orders",
};
/** Offered in the order the work flows, with the destructive ones last. */
const ACTION_ORDER: OrderStatus[] = ["confirmed", "preparing", "ready", "out_for_delivery", "completed", "cancelled", "rejected"];
const DESTRUCTIVE: ReadonlySet<OrderStatus> = new Set(["cancelled", "rejected"]);

/**
 * The bar that appears once orders are selected. It offers every status that
 * is a legal next step for AT LEAST ONE selected order — the server decides,
 * per order, whether the move is allowed, and the dialog afterwards lists the
 * ones it refused and why. Offering only the intersection would hide "confirm"
 * the moment one already-confirmed order was ticked.
 */
export function BulkActions({ selected, onDone }: {
  selected: OrderListRow[];
  /** Called after the batch ran, whatever its outcome: clears the selection. */
  onDone: () => void;
}) {
  const [pending, startTransition] = useTransition();
  const [confirming, setConfirming] = useState<OrderStatus | null>(null);
  const [result, setResult] = useState<{ to: OrderStatus; data: BulkTransitionResult } | null>(null);

  const options = useMemo(() => {
    const legal = new Set<OrderStatus>();
    for (const r of selected) for (const s of nextStatuses(r.status, r.fulfillmentType)) legal.add(s);
    return ACTION_ORDER.filter((s) => legal.has(s));
  }, [selected]);

  const run = (to: OrderStatus) => {
    setConfirming(null);
    startTransition(async () => {
      try {
        const res = await bulkTransitionAction(
          selected.map((r) => r.id), to, DESTRUCTIVE.has(to) ? "Cancelled by staff" : undefined,
        );
        if ("error" in res) { toast.error(res.error); return; }
        setResult({ to, data: res.result });
        onDone();
      } catch (err) {
        toast.error(toastMessageFor(err));
      }
    });
  };

  return (
    <>
      {selected.length > 0 && (
        <div
          role="region" aria-label="Bulk actions"
          className="sticky top-2 z-10 flex flex-wrap items-center gap-2 rounded-xl border bg-card p-3 shadow-sm"
        >
          <span className="text-sm font-medium text-ink">{selected.length} selected</span>
          {options.length === 0 && (
            <span className="text-sm text-muted-foreground">None of the selected orders can change status.</span>
          )}
          {options.map((to) => (
            <Button
              key={to} size="sm" disabled={pending}
              variant={DESTRUCTIVE.has(to) ? "destructive" : "outline"}
              onClick={() => (DESTRUCTIVE.has(to) ? setConfirming(to) : run(to))}
            >
              {ACTION_LABEL[to]}
            </Button>
          ))}
          <Button size="sm" variant="ghost" disabled={pending} onClick={onDone}>Clear</Button>
        </div>
      )}

      <Dialog open={confirming !== null} onOpenChange={(open) => !open && setConfirming(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{confirming ? `${ACTION_LABEL[confirming]}?` : ""}</DialogTitle>
            <DialogDescription>
              {selected.length} order{selected.length === 1 ? "" : "s"} will be stopped and any stock returned. This can&apos;t be undone.
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="outline" onClick={() => setConfirming(null)}>Keep orders</Button>
            <Button variant="destructive" onClick={() => confirming && run(confirming)}>
              {confirming ? ACTION_LABEL[confirming] : ""}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      <Dialog open={result !== null} onOpenChange={(open) => !open && setResult(null)}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Bulk update finished</DialogTitle>
            <DialogDescription>
              {result ? `${result.data.succeeded.length} updated, ${result.data.refused.length} not changed.` : ""}
            </DialogDescription>
          </DialogHeader>
          {result && (
            <div className="space-y-3 text-sm max-h-[50vh] overflow-y-auto">
              {result.data.succeeded.length > 0 && (
                <div>
                  <h3 className="font-medium text-ink">Updated</h3>
                  <p className="text-muted-foreground" data-testid="bulk-succeeded">
                    {result.data.succeeded.map((s) => `#${s.orderNumber}`).join(", ")}
                  </p>
                </div>
              )}
              {result.data.refused.length > 0 && (
                <div>
                  <h3 className="font-medium text-status-danger-fg">Not changed</h3>
                  <ul className="space-y-1" data-testid="bulk-refused">
                    {result.data.refused.map((r) => (
                      <li key={r.orderId} className="text-muted-foreground">
                        <span className="font-mono text-ink">{r.orderNumber === null ? "Unknown order" : `#${r.orderNumber}`}</span>
                        {" — "}{r.message}
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
          <DialogFooter>
            <Button onClick={() => setResult(null)}>Done</Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  );
}
