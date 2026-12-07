import Link from "next/link";
import { ArrowLeft, Download } from "lucide-react";
import { requireMenuPermission } from "../../menu-permission";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { IMPORT_COLUMNS, MAX_IMPORT_ROWS, MAX_IMPORT_BYTES, MAX_IMPORT_STOCK_CHANGES, VARIANT_UNTRACKED } from "@/server/catalog/import-export";
import { ImportForm } from "./ImportForm";

export default async function ImportPage() {
  await requireMenuPermission();
  return (
    <>
      <Link href="/dashboard/menu" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4">
        <ArrowLeft className="size-4" strokeWidth={1.5} /> Menu
      </Link>
      <PageHeader
        eyebrow="Catalog"
        title="Import and export"
        description="Download your catalog as a spreadsheet, edit it, and upload it back. Products are matched by SKU: a known SKU updates, a new one creates."
        action={
          <Button asChild variant="outline">
            <a href="/dashboard/menu/export" download><Download className="size-4" />Export CSV</a>
          </Button>
        }
      />
      <Card className="p-5 mb-6 text-sm text-muted-foreground grid gap-2">
        <p><span className="font-medium text-ink">Columns:</span> <code className="text-xs break-all">{IMPORT_COLUMNS.join(", ")}</code></p>
        <p>Required on every row: sku, name_en, name_ar, price, category_en. Blank cells leave the current value unchanged. A product with variants has one row per variant (retail, pharmacy and timber stores). Up to {MAX_IMPORT_ROWS} rows and {MAX_IMPORT_BYTES / 1024} KB per file. Nothing is written until every row is valid.</p>
        <p><span className="font-medium text-ink">Stock</span> is only read when you tick “Update stock from the file” — so an older export never undoes sales made since. With it ticked, the preview shows current → new stock per row, and the import is refused if any of those figures changes before you import. A blank stock cell changes nothing; to stop tracking, put <code className="text-xs">false</code> in track_stock (or <code className="text-xs">{VARIANT_UNTRACKED}</code> in variant_stock). Up to {MAX_IMPORT_STOCK_CHANGES} stock changes per file. Files saved with semicolons (Excel in Arabic or European settings) are read too.</p>
        <p>Not imported: modifier groups, images, units of measure, branch availability, prescription and featured flags, sale prices — edit those on the product page.</p>
      </Card>
      <ImportForm />
    </>
  );
}
