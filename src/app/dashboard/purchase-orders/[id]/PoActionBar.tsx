"use client";

import { useActionTransition } from "@/components/dashboard/useActionTransition";
import { toast } from "sonner";
import { Send } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { sendPoAction, cancelPoAction, closePoAction } from "./actions";
import { ReceiveStockDialog, type ReceiveDialogLine } from "./ReceiveStockDialog";
import { EnterInvoiceDialog } from "./EnterInvoiceDialog";
import { canTransition, type PoStatus } from "@/server/purchasing/status";

export function PoActionBar({
  po,
}: {
  po: {
    id: string;
    status: PoStatus;
    poNumber: number;
    invoiceTotal?: string | null;
    lines: ReceiveDialogLine[];
  };
}) {
  const [pending, startTransition] = useActionTransition("sendPo");

  function handleSend() {
    startTransition(async () => {
      const res = await sendPoAction(po.id);
      if ("error" in res) {
        toast.error(res.error);
        return;
      }
      toast.success(`PO #${po.poNumber} sent to supplier`);
    });
  }

  const canSend = canTransition(po.status, "sent");
  const canReceive = canTransition(po.status, "partially_received") || canTransition(po.status, "received");
  const canInvoice = po.status === "sent" || po.status === "partially_received" || po.status === "received";
  const canClose = canTransition(po.status, "closed");
  const canCancel = canTransition(po.status, "cancelled") && (po.status === "draft" || po.lines.every((l) => l.qtyReceived === 0));

  if (po.status === "closed" || po.status === "cancelled") {
    return null;
  }

  return (
    <div className="flex flex-wrap items-center gap-2">
      {canCancel && (
        <ConfirmActionButton
          label="Cancel PO"
          title="Cancel Purchase Order"
          description={`Are you sure you want to cancel PO #${po.poNumber}? This action cannot be undone.`}
          confirmLabel="Yes, cancel PO"
          variant="outline"
          size="sm"
          action={async () => {
            const res = await cancelPoAction(po.id);
            if ("error" in res) {
              toast.error(res.error);
              return;
            }
            toast.success(`PO #${po.poNumber} cancelled`);
          }}
        />
      )}

      {canSend && (
        <Button size="sm" onClick={handleSend} disabled={pending}>
          <Send className="size-4 mr-1.5" /> {pending ? "Sending..." : "Send to supplier"}
        </Button>
      )}

      {canReceive && (
        <ReceiveStockDialog poId={po.id} lines={po.lines} />
      )}

      {canInvoice && (
        <EnterInvoiceDialog poId={po.id} currentInvoiceTotal={po.invoiceTotal} />
      )}

      {canClose && (
        <ConfirmActionButton
          label="Close PO"
          title="Close Purchase Order"
          description={`Close PO #${po.poNumber}? This marks the purchasing lifecycle as complete.`}
          confirmLabel="Close PO"
          variant="default"
          size="sm"
          action={async () => {
            const res = await closePoAction(po.id);
            if ("error" in res) {
              toast.error(res.error);
              return;
            }
            toast.success(`PO #${po.poNumber} closed`);
          }}
        />
      )}
    </div>
  );
}
