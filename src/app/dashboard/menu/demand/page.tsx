import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireMenuPermission } from "../../menu-permission";
import { listBackInStockDemand } from "@/server/stock-alerts/service";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";

/** G9: how many shoppers are waiting for each out-of-stock product. Counts only — no addresses. */
export default async function DemandPage() {
  const ctx = await requireMenuPermission();
  const rows = await listBackInStockDemand(ctx.tenantId);
  return (
    <>
      <Link href="/dashboard/menu" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4">
        <ArrowLeft className="size-4" strokeWidth={1.5} /> Menu
      </Link>
      <PageHeader
        eyebrow="Catalog"
        title="Waiting for stock"
        description="Shoppers who asked to be told when a product is back. When you restock a product (and it is published), each of them gets one email."
      />
      {rows.length === 0 ? (
        <EmptyState title="Nobody is waiting" description="Requests appear here when a shopper asks to be told about an out-of-stock product." />
      ) : (
        <Card className="p-5">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="eyebrow">Product</TableHead>
                <TableHead className="eyebrow text-right">Waiting</TableHead>
                <TableHead className="eyebrow">Since</TableHead>
                <TableHead className="eyebrow">Now</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map((r) => (
                <TableRow key={r.productId}>
                  <TableCell>
                    <Link href={`/dashboard/menu/products/${r.productId}`} className="font-medium text-ink hover:underline">{r.nameEn}</Link>
                    <span className="ms-2 text-muted-foreground" dir="rtl">{r.nameAr}</span>
                  </TableCell>
                  <TableCell className="text-right font-mono">{r.open}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">{r.oldest.toISOString().slice(0, 10)}</TableCell>
                  <TableCell className="text-sm">
                    {!r.isPublished ? "Draft — publish to notify" : r.inStock ? "In stock — emails go out shortly" : "Out of stock"}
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
