import { Card } from "@/components/ui/card";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { formatVariance } from "@/lib/count-qty";
import type { CountSheetRow } from "@/server/inventory/read";

/**
 * A completed count, as it was: the figure the system held when each item was
 * counted, what was found, and the variance that was posted to the ledger.
 * Deliberately has no inputs — a closed count is evidence, not a draft.
 */
export function CountRecord({ rows }: { rows: CountSheetRow[] }) {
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
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Card>
  );
}
