import Link from "next/link";
import { ArrowLeft } from "lucide-react";
import { requireMenuPermission } from "../../menu-permission";
import { listCategories, listProducts } from "@/server/catalog/service";
import { listBranches } from "@/server/branches/service";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { BulkEditor } from "./BulkEditor";

export default async function BulkEditPage() {
  const ctx = await requireMenuPermission();
  const [cats, prods, branches] = await Promise.all([
    listCategories(ctx.tenantId), listProducts(ctx.tenantId), listBranches(ctx.tenantId),
  ]);
  return (
    <>
      <Link href="/dashboard/menu" className="inline-flex items-center gap-1.5 text-sm text-muted-foreground hover:text-foreground mb-4">
        <ArrowLeft className="size-4" strokeWidth={1.5} /> Menu
      </Link>
      <PageHeader
        eyebrow="Catalog"
        title="Bulk edit"
        description="Select products, choose one change, preview it, then apply. Prices change the regular price only; results are rounded to 2 decimals (half up)."
      />
      {prods.length === 0 ? (
        <EmptyState title="No products yet" description="Add products to your menu first." />
      ) : (
        <BulkEditor
          products={prods.map((p) => ({ id: p.id, name: p.nameEn, categoryId: p.categoryId, price: p.basePrice, published: p.isPublished }))}
          categories={cats.map((c) => ({ id: c.id, name: c.nameEn }))}
          branches={branches.map((b) => ({ id: b.id, name: b.name }))}
        />
      )}
    </>
  );
}
