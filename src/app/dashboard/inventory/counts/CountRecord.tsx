import { Card } from "@/components/ui/card";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { formatVariance } from "@/lib/count-qty";
import type { CountSheetRow } from "@/server/inventory/read";

/**
 * A closed count, as it was: the figure the system held when each item was
 * snapshotted, what was found, and the variance — posted to the ledger if the
 * count was completed, kept only as a record if it was cancelled.
 * Deliberately has no inputs — a closed count is evidence, not a draft.
 */
export function CountRecord({ rows }: { rows: CountSheetRow[] }) {
  // Stock that moved between a line's snapshot and completion was acknowledged
  // by whoever completed the count; the record keeps that figure in view.
  const anyMoved = rows.some((r) => r.movementQty !== 0);
  return (
    <Card className="overflow-x-auto p-0">
      <Table>
        <TableHeader>
          <TableRow>
            <TableHead>Item</TableHead>
            <TableHead>Unit</TableHead>
            <TableHead className="text-right">System</TableHead>
            <TableHead className="text-right">Counted</TableHead>
            <TableHead className="text-right">Variance</TableHead>
            {anyMoved && <TableHead className="text-right">Moved during count</TableHead>}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((row) => (
            <TableRow key={row.itemId}>
              <TableCell className="font-medium">{row.nameEn}</TableCell>
              <TableCell className="font-mono text-xs">{row.baseUom}</TableCell>
              <TableCell className="text-right tabular-nums">{row.systemQty}</TableCell>
              <TableCell className="text-right tabular-nums">{row.countedQty ?? "—"}</TableCell>
              <TableCell className={`text-right tabular-nums ${row.varianceQty !== null && row.varianceQty < 0 ? "text-destructive font-semibold" : ""}`}>
                {formatVariance(row.varianceQty)}
              </TableCell>
              {anyMoved && (
                <TableCell className="text-right tabular-nums">
                  {row.movementQty !== 0 ? formatVariance(row.movementQty) : "—"}
                </TableCell>
              )}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}
