"use client";
import { useState, useTransition } from "react";
import { toast } from "sonner";
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import {
  readCountedQty, countVariance, formatVariance, changedCountEntries, type ChangedCountEntry,
} from "@/lib/count-qty";
import { formatMoney } from "@/lib/money";
import type { CountSheetRow, CountSheetFilter, CountTotals } from "@/server/inventory/read";
import type { CountActionError, CountActionResult, CountReview } from "./actions";
import { CountHelp } from "./CountHelp";

const FORM_ID = "count-sheet";

const PROBLEM_LABEL = {
  not_a_number: "Not a number", whole_units: "Whole units only",
  too_many_decimals: "Max 3 decimals", quantity_too_large: "Too large",
} as const;

const FILTERS: { key: CountSheetFilter; label: string; count: (t: CountTotals) => number }[] = [
  { key: "all", label: "All items", count: (t) => t.lines },
  { key: "uncounted", label: "Not counted", count: (t) => t.lines - t.counted },
  { key: "review", label: "Needs review", count: (t) => t.needsReview },
];

const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const time = (d: Date) => d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" });

/**
 * One page of an open count: a row per item, the system figure the count was
 * started against, how far stock has moved since, a text field for what was
 * found on the shelf, and the variance as it is typed.
 *
 * Every system figure shown is the line's STORED snapshot, and completion posts
 * counted minus that figure — so the variance on screen is the variance posted.
 *
 * Quantities are held as TEXT and parsed only at submit (the way
 * ReorderRuleForm does), so "7." mid-keystroke is not coerced and an empty
 * field stays "not counted" rather than becoming zero.
 *
 * Only edited rows are held in state, each against the line version it was
 * typed on. A save sends just those rows; when the server answers with a newer
 * version of a line — this save landing, or a colleague's — the edit made
 * against the old one is dropped and the row shows what is stored.
 */
export function CountSheet({
  rows, totals, page, pageSize, totalRows, filter, query, currency,
  saveAction, reviewAction, completeAction, recountAction, addNewItemsAction, cancelAction, onNavigate,
}: {
  rows: CountSheetRow[]; totals: CountTotals; page: number; pageSize: number; totalRows: number;
  filter: CountSheetFilter;
  /** The search the rows were fetched with ("" for none). */
  query: string;
  currency: string;
  saveAction: (entries: ChangedCountEntry[]) => Promise<CountActionResult>;
  reviewAction: (entries: ChangedCountEntry[]) => Promise<{ review: CountReview } | CountActionError>;
  completeAction: (entries: ChangedCountEntry[], expectedRevision?: number) => Promise<CountActionResult>;
  recountAction: (itemId: string, expectedVersion: number) => Promise<CountActionResult>;
  addNewItemsAction: () => Promise<CountActionResult>;
  cancelAction: () => Promise<CountActionResult>;
  /** Injected (the screen passes the router's push) so the sheet renders without a router. */
  onNavigate: (href: string) => void;
}) {
  const [edits, setEdits] = useState<Record<string, { text: string; version: number }>>({});
  const [acks, setAcks] = useState<Record<string, number>>({});
  const [review, setReview] = useState<CountReview | null>(null);
  const [search, setSearch] = useState(query);
  const [busy, startBusy] = useTransition();

  const savedText = (row: CountSheetRow) => (row.countedQty === null ? "" : String(row.countedQty));
  const textOf = (row: CountSheetRow) =>
    edits[row.itemId]?.version === row.version ? edits[row.itemId].text : savedText(row);
  const ticked = (row: CountSheetRow) => acks[row.itemId] === row.version;

  const readChanges = () => changedCountEntries(
    rows,
    Object.fromEntries(rows.map((r) => [r.itemId, textOf(r)])),
    Object.fromEntries(rows.map((r) => [r.itemId, ticked(r)])),
  );

  /** Shows a refusal and reports whether the action went through. */
  const went = (res: CountActionResult): boolean => {
    if (res && "error" in res) {
      toast.error(res.error);
      return false;
    }
    return true;
  };

  const save = (e: React.FormEvent) => {
    e.preventDefault();
    const changes = readChanges();
    if ("error" in changes) return void toast.error(changes.error);
    startBusy(async () => {
      if (went(await saveAction(changes.entries))) toast.success("Progress saved");
    });
  };

  /** Leaving the page drops what is typed on it, so anything unsaved is saved first. */
  const leave = (href: string) => {
    const changes = readChanges();
    if ("error" in changes) return void toast.error(changes.error);
    if (changes.entries.length === 0) return onNavigate(href);
    startBusy(async () => {
      if (went(await saveAction(changes.entries))) onNavigate(href);
    });
  };

  const recount = (row: CountSheetRow) => startBusy(async () => {
    if (went(await recountAction(row.itemId, row.version))) {
      toast.success(`${row.nameEn}: system figure retaken. Count it again.`);
    }
  });

  const openReview = () => {
    const changes = readChanges();
    if ("error" in changes) return void toast.error(changes.error);
    startBusy(async () => {
      const res = await reviewAction(changes.entries);
      if ("error" in res) return void toast.error(res.error);
      setReview(res.review);
    });
  };

  const complete = (reviewed: CountReview) => startBusy(async () => {
    if (went(await completeAction([], reviewed.revision))) toast.success("Count completed — adjustments posted");
  });

  const href = (to: { page?: number; filter?: CountSheetFilter; query?: string }) => {
    const f = to.filter ?? filter;
    const q = (to.query ?? query).trim();
    return `?page=${to.page ?? 1}${f === "all" ? "" : `&filter=${f}`}${q ? `&q=${encodeURIComponent(q)}` : ""}`;
  };
  const lastPage = Math.max(1, Math.ceil(totalRows / pageSize));

  return (
    <>
      {totals.newItems > 0 && (
        <Card className="mb-4 flex flex-wrap items-center justify-between gap-3 p-4 text-sm">
          <p>
            {totals.newItems === 1
              ? "1 item was created since this count started and is not on it yet."
              : `${totals.newItems} items were created since this count started and are not on it yet.`}
          </p>
          <Button
            type="button" variant="outline" size="sm" disabled={busy}
            onClick={() => startBusy(async () => { if (went(await addNewItemsAction())) toast.success("Items added to the count"); })}
          >
            {totals.newItems === 1 ? "Add it to the count" : "Add them to the count"}
          </Button>
        </Card>
      )}

      {totals.needsReview > 0 && (
        <Card className="mb-4 border-destructive/40 p-4 text-sm">
          <p className="font-medium text-destructive">
            {plural(totals.needsReview, "counted item has", "counted items have")} stock movement to review
          </p>
          <p className="mt-1 text-muted-foreground">
            Stock moved after the system figure was taken. If you counted the shelf before it moved, tick
            Acknowledge and save. If you counted after, or are not sure, press Recount and count it again.
            The count cannot be completed until each one is dealt with.
          </p>
        </Card>
      )}

      {/* A paged sheet cannot be searched with the browser's find: most of it
          is not on the page. Its own form, so Enter searches rather than saves. */}
      <form
        role="search" className="mb-3 flex flex-wrap items-center gap-2"
        onSubmit={(e) => { e.preventDefault(); leave(href({ query: search })); }}
      >
        <Input
          type="search" aria-label="Find an item" placeholder="Find an item by name or SKU"
          className="h-9 w-full sm:w-72" value={search} onChange={(e) => setSearch(e.target.value)}
        />
        <Button type="submit" variant="outline" size="sm" disabled={busy}>Search</Button>
        {query && (
          <>
            <Button type="button" variant="ghost" size="sm" disabled={busy} onClick={() => { setSearch(""); leave(href({ query: "" })); }}>
              Clear
            </Button>
            <span className="text-sm text-muted-foreground">
              {totalRows === 1 ? "1 item matches" : `${totalRows} items match`} &quot;{query}&quot;
            </span>
          </>
        )}
      </form>

      <div className="mb-3 flex flex-wrap gap-2">
        {FILTERS.map((f) => (
          <Button
            key={f.key} type="button" size="sm" variant={f.key === filter ? "default" : "outline"}
            aria-pressed={f.key === filter} disabled={busy} onClick={() => leave(href({ filter: f.key }))}
          >
            {f.label} ({f.count(totals)})
          </Button>
        ))}
      </div>

      <form id={FORM_ID} onSubmit={save}>
        <Card className="overflow-x-auto p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Item</TableHead>
                <TableHead className="hidden sm:table-cell">Unit</TableHead>
                <TableHead className="text-right">System</TableHead>
                <TableHead className="text-right">Moved since</TableHead>
                <TableHead className="text-right sm:w-40">Counted</TableHead>
                <TableHead className="text-right sm:w-32">Variance</TableHead>
                <TableHead className="w-0" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.length === 0 && (
                <TableRow>
                  <TableCell colSpan={7} className="py-8 text-center text-muted-foreground">Nothing to show here.</TableCell>
                </TableRow>
              )}
              {rows.map((row) => {
                const text = textOf(row);
                const read = readCountedQty(text, row.baseUom);
                const variance = read.ok ? countVariance(row.systemQty, text) : null;
                const moved = row.movementQty !== 0;
                const acknowledged = moved && row.acknowledgedMovementQty === row.movementQty;
                return (
                  <TableRow key={row.itemId} className={row.needsReview ? "bg-destructive/5" : undefined}>
                    {/* Shelves are counted phone in hand: the name wraps and the
                        unit folds under it, so the field stays on screen. */}
                    <TableCell className="font-medium whitespace-normal">
                      {row.nameEn}
                      <span className="block font-mono text-xs font-normal text-muted-foreground sm:hidden">{row.baseUom}</span>
                    </TableCell>
                    <TableCell className="hidden font-mono text-xs sm:table-cell">{row.baseUom}</TableCell>
                    <TableCell className="text-right tabular-nums">
                      {row.systemQty}
                      <span className="block text-xs text-muted-foreground" suppressHydrationWarning>as of {time(row.snapshotAt)}</span>
                    </TableCell>
                    <TableCell className={`text-right tabular-nums ${moved ? "font-semibold" : "text-muted-foreground"}`}>
                      {moved ? formatVariance(row.movementQty) : "—"}
                    </TableCell>
                    <TableCell className="text-right">
                      <Input
                        type="text"
                        inputMode={row.baseUom === "each" ? "numeric" : "decimal"}
                        autoComplete="off"
                        aria-label={`Counted quantity for ${row.nameEn}`}
                        aria-invalid={!read.ok || undefined}
                        className="ml-auto h-9 w-24 text-right tabular-nums sm:w-28"
                        value={text}
                        onChange={(e) => setEdits((v) => ({ ...v, [row.itemId]: { text: e.target.value, version: row.version } }))}
                      />
                    </TableCell>
                    <TableCell
                      className={`text-right tabular-nums ${!read.ok || (variance !== null && variance < 0) ? "text-destructive font-semibold" : ""}`}
                    >
                      {read.ok ? formatVariance(variance) : PROBLEM_LABEL[read.problem]}
                    </TableCell>
                    <TableCell className="text-right whitespace-nowrap">
                      {moved && (
                        <div className="flex items-center justify-end gap-3">
                          {acknowledged && (
                            <span className="text-xs text-muted-foreground">
                              Movement of {formatVariance(row.movementQty)} acknowledged
                            </span>
                          )}
                          {!acknowledged && row.countedQty !== null && (
                            <label className="flex items-center gap-1.5 text-xs">
                              <input
                                aria-label={`Acknowledge the movement of ${formatVariance(row.movementQty)} for ${row.nameEn}`}
                                type="checkbox"
                                className="size-4"
                                checked={ticked(row)}
                                onChange={(e) => setAcks((a) => ({ ...a, [row.itemId]: e.target.checked ? row.version : -1 }))}
                              />
                              Acknowledge
                            </label>
                          )}
                          <Button
                            type="button" variant="outline" size="sm" disabled={busy}
                            aria-label={`Recount ${row.nameEn}`} onClick={() => recount(row)}
                          >
                            Recount
                          </Button>
                        </div>
                      )}
                    </TableCell>
                  </TableRow>
                );
              })}
            </TableBody>
          </Table>
        </Card>
      </form>

      {lastPage > 1 && (
        <div className="mt-3 flex items-center justify-end gap-3 text-sm">
          <Button type="button" variant="outline" size="sm" disabled={busy || page <= 1} onClick={() => leave(href({ page: page - 1 }))}>
            Previous
          </Button>
          <span className="text-muted-foreground">Page {page} of {lastPage}</span>
          <Button type="button" variant="outline" size="sm" disabled={busy || page >= lastPage} onClick={() => leave(href({ page: page + 1 }))}>
            Next
          </Button>
        </div>
      )}

      {/* Outside the form on purpose: a button inside it would submit the sheet
          as well as opening the confirmation. */}
      <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
        <p className="text-sm text-muted-foreground">
          {totals.counted} of {totals.lines} items counted. Items left empty are not adjusted.
        </p>
        <div className="flex flex-wrap gap-2">
          <ConfirmActionButton
            action={cancelAction}
            label="Cancel count"
            variant="ghost"
            title="Cancel this count?"
            description="Nothing is posted to the stock ledger and the figures entered so far are kept only as a record. The location can then be counted afresh. This cannot be undone."
            confirmLabel="Cancel the count"
            successMessage="Count cancelled — nothing was posted"
          />
          <Button type="submit" form={FORM_ID} variant="outline" disabled={busy}>
            {busy ? "Saving…" : "Save progress"}
          </Button>
          <Button type="button" disabled={busy} onClick={openReview}>Complete count</Button>
        </div>
      </div>

      <CountHelp />

      <AlertDialog open={review !== null} onOpenChange={(open) => { if (!open) setReview(null); }}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Complete this count?</AlertDialogTitle>
            <AlertDialogDescription>
              Each variance is posted to the stock ledger as an adjustment and the count is closed. This cannot be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          {review && <ReviewSummary totals={review.totals} currency={currency} />}
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            {review && review.totals.needsReview > 0 ? (
              <Button type="button" variant="outline" onClick={() => { setReview(null); leave(href({ filter: "review" })); }}>
                Show items to review
              </Button>
            ) : (
              <AlertDialogAction disabled={!review || review.totals.counted === 0} onClick={() => review && complete(review)}>
                Complete and post adjustments
              </AlertDialogAction>
            )}
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}

/** What completing would post, over the whole count: how many items over and under, and what that is worth. */
function ReviewSummary({ totals: t, currency }: { totals: CountTotals; currency: string }) {
  const varianceLines = t.over + t.under;
  const costed = varianceLines - t.uncostedVarianceLines;
  const uncounted = t.lines - t.counted;
  return (
    <div className="space-y-2 text-sm">
      <p>
        {t.counted} of {t.lines} items counted.
        {uncounted === 1 && " The 1 item not counted is left as it is."}
        {uncounted > 1 && ` The ${uncounted} items not counted are left as they are.`}
      </p>
      <ul className="space-y-1">
        <li className="flex justify-between gap-4">
          <span>Over (more on the shelf than the system held)</span>
          <span className="tabular-nums"><Badge variant="secondary">{plural(t.over, "item", "items")}</Badge></span>
        </li>
        <li className="flex justify-between gap-4">
          <span>Under (less on the shelf than the system held)</span>
          <span className="tabular-nums"><Badge variant="secondary">{plural(t.under, "item", "items")}</Badge></span>
        </li>
        <li className="flex justify-between gap-4">
          <span>No variance</span>
          <span className="tabular-nums"><Badge variant="secondary">{plural(t.counted - varianceLines, "item", "items")}</Badge></span>
        </li>
      </ul>
      {varianceLines > 0 && (costed > 0 ? (
        <p>
          Value at each item&apos;s default cost: {formatMoney(t.overValue, currency)} over,{" "}
          {formatMoney(Math.abs(t.underValue), currency)} under, net{" "}
          <span className="font-semibold">{formatMoney(t.overValue + t.underValue, currency)}</span>.
          {t.uncostedVarianceLines > 0 && ` ${plural(t.uncostedVarianceLines, "item has", "items have")} no cost and ${t.uncostedVarianceLines === 1 ? "is" : "are"} not in these figures.`}
        </p>
      ) : (
        <p className="text-muted-foreground">These items have no cost recorded, so no value can be shown.</p>
      ))}
      {t.counted === 0 && <p className="font-medium text-destructive">Nothing has been counted yet.</p>}
      {t.needsReview > 0 && (
        <p className="font-medium text-destructive">
          {plural(t.needsReview, "counted item has", "counted items have")} stock movement to review. Recount or
          acknowledge each one before completing.
        </p>
      )}
    </div>
  );
}
