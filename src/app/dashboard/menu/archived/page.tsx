import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireMenuPermission } from "../../menu-permission";
import { listArchivedProducts } from "@/server/catalog/archive";
import { listCategories } from "@/server/catalog/service";
import { restoreProductAction, deleteProductAction } from "../products/actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { Card } from "@/components/ui/card";

/** G9: archived products — restore (as a draft), or delete for good if never sold. */
export default async function ArchivedProductsPage() {
  const ctx = await requireMenuPermission();
  const [archived, cats] = await Promise.all([listArchivedProducts(ctx.tenantId), listCategories(ctx.tenantId)]);
  const catName = new Map(cats.map((c) => [c.id, c.nameEn]));

  return (
    <>
      <Link href="/dashboard/menu" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4">
        <ArrowLeft className="size-4" strokeWidth={1.5} /> Menu
      </Link>
      <PageHeader
        eyebrow="Catalog"
        title="Archived products"
        description="Hidden from your storefront, POS and WhatsApp menu. Orders, reports, stock and tax records still show them."
      />
      {archived.length === 0 ? (
        <EmptyState title="Nothing archived" description="Products you archive appear here so you can restore them later." />
      ) : (
        <Card className="p-0 divide-y">
          {archived.map((p) => (
            <div key={p.id} className="flex flex-wrap items-center justify-between gap-3 p-4">
              <div className="min-w-0">
                <Link href={`/dashboard/menu/products/${p.id}`} className="font-medium text-ink hover:underline">{p.nameEn}</Link>
                <div className="text-xs text-muted-foreground">
                  {catName.get(p.categoryId) ?? "—"} · {p.sku ? `SKU ${p.sku} · ` : ""}archived {p.archivedAt?.toISOString().slice(0, 10)}
                  {p.hasSales ? " · has sales history" : " · never sold"}
                </div>
              </div>
              <div className="flex gap-2">
                <ConfirmActionButton
                  action={restoreProductAction.bind(null, p.id)}
                  label="Restore"
                  variant="outline"
                  size="sm"
                  title={`Restore "${p.nameEn}"?`}
                  description="It returns to your menu as a draft. Publish it when it is ready to sell."
                  successMessage="Restored as a draft"
                />
                {!p.hasSales && (
                  <ConfirmActionButton
                    action={deleteProductAction.bind(null, p.id)}
                    label="Delete permanently"
                    size="sm"
                    title={`Delete "${p.nameEn}" permanently?`}
                    description="It was never sold, so nothing else refers to it. This can't be undone."
                    successMessage="Product deleted"
                  />
                )}
              </div>
            </div>
          ))}
        </Card>
      )}
    </>
  );
}
