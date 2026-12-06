"use client";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { parseCountedQty, countVariance, formatVariance } from "@/lib/count-qty";
import type { CountSheetRow } from "@/server/inventory/read";
import type { CountEntry } from "@/server/inventory/service";

type ActionResult = void | { error: string } | undefined;
type SheetAction = (entries: CountEntry[]) => Promise<ActionResult>;

const FORM_ID = "count-sheet";

/**
 * The open count: one row per item, a text field for what was found on the
 * shelf, and the variance against the system figure as it is typed.
 *
 * Quantities are held as TEXT and parsed only at submit (the way
 * ReorderRuleForm does), so "7." mid-keystroke is not coerced, an empty field
 * stays "not counted" rather than becoming zero, and one unreadable figure
 * stops the save with the item named instead of silently posting a NaN.
 *
 * Saving sends the whole sheet; the server keeps each line's original system
 * figure and re-measures only what changed.
 */
export function CountSheet({ rows, saveAction, completeAction }: {
  rows: CountSheetRow[]; saveAction: SheetAction; completeAction: SheetAction;
}) {
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(rows.map((r) => [r.itemId, r.countedQty === null ? "" : String(r.countedQty)])));
  const [saving, startSaving] = useTransition();

  const readSheet = (): { entries: CountEntry[] } | { error: string } => {
    const entries: CountEntry[] = [];
    for (const row of rows) {
      const parsed = parseCountedQty(values[row.itemId] ?? "");
      if (!parsed.ok) {
        return { error: `${row.nameEn}: enter a number of zero or more, or leave it empty` };
      }
      entries.push({ itemId: row.itemId, countedQty: parsed.value });
    }
    return { entries };
  };

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    const sheet = readSheet();
    if ("error" in sheet) {
      toast.error(sheet.error);
      return;
    }
    startSaving(async () => {
      const res = await saveAction(sheet.entries);
      if (res && "error" in res) {
        toast.error(res.error);
        return;
      }
      toast.success("Progress saved");
    });
  };

  const complete = async (): Promise<ActionResult> => {
    const sheet = readSheet();
    return "error" in sheet ? sheet : completeAction(sheet.entries);
  };

  const countedCount = rows.filter((r) => (values[r.itemId] ?? "").trim() !== "").length;

  return (
    <>
      <form id={FORM_ID} onSubmit={save}>
        <Card className="overflow-x-auto p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Item</TableHead>
                <TableHead className="hidden sm:table-cell">Unit</TableHead>
                <TableHead className="text-right">System</TableHead>
                <TableHead className="text-right sm:w-40">Counted</TableHead>
                <TableHead className="text-right sm:w-32">Variance</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((row) => {
                const text = values[row.itemId] ?? "";
                const unreadable = !parseCountedQty(text).ok;
                const variance = countVariance(row.systemQty, text);
                return (
                  <TableRow key={row.itemId}>
                    {/* Shelves are counted phone in hand: the name wraps and the
                        unit folds under it, so the field stays on screen. */}
                    <TableCell className="font-medium whitespace-normal">
                      {row.nameEn}
                      <span className="block font-mono text-xs font-normal text-muted-foreground sm:hidden">{row.baseUom}</span>
                    </TableCell>
                    <TableCell className="hidden font-mono text-xs sm:table-cell">{row.baseUom}</TableCell>
                    <TableCell className="text-right tabular-nums">{row.systemQty}</TableCell>
                    <TableCell className="text-right">
                      <Input
                        type="text"
                        inputMode="decimal"
                        autoComplete="off"
                        aria-label={`Counted quantity for ${row.nameEn}`}
                        aria-invalid={unreadable || undefined}
                        className="ml-auto h-9 w-24 text-right tabular-nums sm:w-28"
                        value={text}
                        onChange={(e) => setValues((v) => ({ ...v, [row.itemId]: e.target.value }))}
                      />
                    </TableCell>
                    <TableCell
                      className={`text-right tabular-nums ${unreadable || (variance !== null && variance < 0) ? "text-destructive font-semibold" : ""}`}
                    >
                      {unreadable ? "Not a number" : formatVariance(variance)}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      </form>

      {/* Outside the form on purpose: a button inside it would submit the sheet
          as well as opening the confirmation. */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {countedCount} of {rows.length} items counted. Items left empty are not adjusted.
        </p>
        <div className="flex flex-wrap gap-2">
          <Button type="submit" form={FORM_ID} variant="outline" disabled={saving}>
            {saving ? "Saving…" : "Save progress"}
          </Button>
          <ConfirmActionButton
            action={complete}
            label="Complete count"
            variant="default"
            title="Complete this count?"
            description="Each variance is posted to the stock ledger as an adjustment and the count is closed. This cannot be undone."
            confirmLabel="Complete and post adjustments"
            successMessage="Count completed — adjustments posted"
          />
        </div>
      </div>
    </>
  );
}
