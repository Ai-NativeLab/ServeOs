"use client";

import { useState, useTransition } from "react";
import { toast } from "sonner";
import { PackageCheck } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { postReceiptAction } from "./actions";
import { buildReceiptLines, remainingToReceive } from "../decimal-fields";
import type { UnitOfMeasure } from "@/server/catalog/uom";

export type ReceiveDialogLine = {
  id: string;
  itemNameEn: string;
  qtyOrdered: number;
  qtyReceived: number;
  uom: UnitOfMeasure;
};

export function ReceiveStockDialog({
  poId,
  lines,
}: {
  poId: string;
  lines: ReceiveDialogLine[];
}) {
  const [open, setOpen] = useState(false);
  const [pending, startTransition] = useTransition();
  const [deliveryNote, setDeliveryNote] = useState("");
  const [expiryAt, setExpiryAt] = useState("");

  // What is still to arrive, per line, as the text to pre-fill.
  const allRemaining = () =>
    Object.fromEntries(lines.map((l) => [l.id, remainingToReceive(l.qtyOrdered, l.qtyReceived)]));

  // Held as the TEXT the user typed and parsed once, at submit (#160) — see
  // ../decimal-fields. Coercing to a number per keystroke wrote a 0 back under
  // the cursor whenever the field was emptied.
  const [receivedQtys, setReceivedQtys] = useState<Record<string, string>>(allRemaining);

  function resetQtys() {
    setReceivedQtys(allRemaining());
    setDeliveryNote("");
    setExpiryAt("");
  }

  function handleOpenChange(nextOpen: boolean) {
    setOpen(nextOpen);
    if (nextOpen) {
      resetQtys();
    }
  }

  function updateQty(lineId: string, val: string) {
    setReceivedQtys((prev) => ({ ...prev, [lineId]: val }));
  }

  function handleReceiveAll() {
    setReceivedQtys(allRemaining());
  }

  function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    // Parsed here, once. An empty field is an error naming its item, not a 0.
    const parsed = buildReceiptLines(lines, receivedQtys, expiryAt);
    if ("error" in parsed) {
      toast.error(parsed.error);
      return;
    }

    startTransition(async () => {
      const res = await postReceiptAction(poId, {
        supplierDeliveryNote: deliveryNote || undefined,
        lines: parsed.lines,
      });

      if ("error" in res) {
        toast.error(res.error);
        return;
      }

      toast.success("Stock received successfully and inventory lots updated");
      setOpen(false);
    });
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogTrigger asChild>
        <Button size="sm">
          <PackageCheck className="size-4 mr-1.5" /> Receive stock
        </Button>
      </DialogTrigger>
      <DialogContent className="sm:max-w-2xl">
        <form onSubmit={onSubmit}>
          <DialogHeader>
            <DialogTitle>Receive stock</DialogTitle>
            <DialogDescription>
              Record delivered goods into inventory lots and increase on-hand stock.
            </DialogDescription>
          </DialogHeader>

          <div className="space-y-4 py-4">
            <div className="grid gap-4 sm:grid-cols-2">
              <div className="space-y-1.5">
                <Label htmlFor="deliveryNote">Delivery note # (optional)</Label>
                <Input
                  id="deliveryNote"
                  placeholder="e.g. DN-9841"
                  value={deliveryNote}
                  onChange={(e) => setDeliveryNote(e.target.value)}
                />
              </div>
              <div className="space-y-1.5">
                <Label htmlFor="expiryAt">Lot expiry date (optional)</Label>
                <Input
                  id="expiryAt"
                  type="date"
                  value={expiryAt}
                  onChange={(e) => setExpiryAt(e.target.value)}
                />
              </div>
            </div>

            <div className="flex justify-between items-center pt-2">
              {/* A heading, not a <Label>: it names the table, and a label with
                  no control is announced as an orphan. Each row's input
                  carries its own accessible name. */}
              <p id="receive-qty-heading" className="text-xs leading-none font-semibold uppercase tracking-wider text-muted-foreground">
                Delivered quantities
              </p>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-xs h-7"
                onClick={handleReceiveAll}
              >
                Fill all remaining
              </Button>
            </div>

            <div className="border rounded-md overflow-hidden">
              <Table aria-labelledby="receive-qty-heading">
                <TableHeader>
                  <TableRow>
                    <TableHead className="eyebrow">Item</TableHead>
                    <TableHead className="eyebrow">Ordered</TableHead>
                    <TableHead className="eyebrow">Prev Received</TableHead>
                    <TableHead className="eyebrow w-36">Now Receiving</TableHead>
                  </TableRow>
                </TableHeader>
                <TableBody>
                  {lines.map((l) => {
                    const remaining = remainingToReceive(l.qtyOrdered, l.qtyReceived);
                    return (
                      <TableRow key={l.id}>
                        <TableCell className="font-medium text-sm">
                          {l.itemNameEn} <span className="uppercase text-xs text-muted-foreground">({l.uom})</span>
                        </TableCell>
                        <TableCell className="text-sm font-mono">{l.qtyOrdered}</TableCell>
                        <TableCell className="text-sm font-mono text-muted-foreground">{l.qtyReceived}</TableCell>
                        <TableCell>
                          {/* Text with a decimal keypad, not a number input, which
                              drops Arabic-Indic digits and "٫" as they are typed. */}
                          <Input
                            type="text"
                            inputMode="decimal"
                            autoComplete="off"
                            aria-label={`Quantity received now for ${l.itemNameEn}`}
                            value={receivedQtys[l.id] ?? ""}
                            onChange={(e) => updateQty(l.id, e.target.value)}
                            className="h-8 font-mono"
                            placeholder={remaining}
                          />
                        </TableCell>
                      </TableRow>
                    );
                  })}
                </TableBody>
              </Table>
            </div>
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="ghost"
              onClick={() => setOpen(false)}
              disabled={pending}
            >
              Cancel
            </Button>
            <Button type="submit" disabled={pending}>
              {pending ? "Posting receipt..." : "Post receipt"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
