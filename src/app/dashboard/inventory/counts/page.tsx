import Link from "next/link";
import { requireInventoryPermission } from "../../inventory-permission";
import { listLocations, listCountSummaries } from "@/server/inventory/read";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Table, TableHeader, TableBody, TableRow, TableHead, TableCell } from "@/components/ui/table";
import { startCountAction } from "./actions";

const selectCls = "h-9 w-full rounded-md border border-input bg-background px-3 text-sm";

const STATUS_LABEL = { open: "In progress", committed: "Completed", cancelled: "Cancelled" } as const;

export default async function StockCountsPage() {
  // inventory:count, not inventory:manage — staff count shelves without being
  // able to re-cost or reconfigure stock.
  const ctx = await requireInventoryPermission("inventory:count");
  const [locations, counts] = await Promise.all([
    listLocations(ctx.tenantId),
    listCountSummaries(ctx.tenantId, { limit: 100 }),
  ]);
  const countable = locations.filter((l) => l.isActive);

  const back = (
    <Button asChild variant="outline" size="sm">
      <Link href="/dashboard/inventory">Stock on hand</Link>
    </Button>
  );

  return (
    <>
      <PageHeader
        eyebrow="Inventory"
        title="Stock counts"
        description="Count what is actually on the shelf. Completing a count posts the differences to the stock ledger."
        action={back}
      />

      {countable.length === 0 ? (
        <EmptyState
          title="Nowhere to count yet"
          description="A storage location is created the first time stock is received. Receive stock against an item, then come back to count it."
          action={back}
        />
      ) : (
        <Card className="mb-6 max-w-xl p-5">
          <h2 className="eyebrow mb-3 text-primary">Start a count</h2>
          <ToastForm action={startCountAction} successMessage="Count started" className="flex flex-wrap items-end gap-3">
            <div className="min-w-48 flex-1 space-y-1.5">
              <Label htmlFor="locationId">Storage location</Label>
              <select id="locationId" name="locationId" className={selectCls} defaultValue={countable[0].id}>
                {countable.map((l) => (
                  <option key={l.id} value={l.id}>{l.name} · {l.kind.replace(/_/g, " ")}</option>
                ))}
              </select>
            </div>
            <SubmitButton>Start count</SubmitButton>
          </ToastForm>
          <p className="mt-3 text-xs text-muted-foreground">
            A location with a count already in progress reopens that count rather than starting a second.
          </p>
        </Card>
      )}

      {counts.length > 0 && (
        <Card className="overflow-x-auto p-0">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Started</TableHead>
                <TableHead>Location</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="text-right">Items counted</TableHead>
                <TableHead className="text-right">With a variance</TableHead>
                <TableHead className="w-0" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {counts.map((c) => (
                <TableRow key={c.id}>
                  <TableCell className="text-muted-foreground">{c.startedAt.toLocaleString()}</TableCell>
                  <TableCell className="font-medium">{c.locationName}</TableCell>
                  <TableCell>
                    <Badge variant={c.status === "open" ? "default" : "secondary"}>{STATUS_LABEL[c.status]}</Badge>
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{c.countedLines}</TableCell>
                  <TableCell className="text-right tabular-nums">{c.varianceLines}</TableCell>
                  <TableCell className="text-right">
                    <Button asChild variant={c.status === "open" ? "outline" : "ghost"} size="sm">
                      <Link href={`/dashboard/inventory/counts/${c.id}`}>{c.status === "open" ? "Continue" : "View"}</Link>
                    </Button>
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
        </Card>
      )}
    </>
  );
}
