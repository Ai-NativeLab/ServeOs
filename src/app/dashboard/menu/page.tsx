import Link from "next/link";
import { Plus, Pencil, ImageIcon } from "lucide-react";
import { listCategories, listProducts } from "@/server/catalog/service";
import { requireMenuPermission } from "../menu-permission";
import { getTenantById } from "@/server/tenancy";
import { getCapabilities, selectStorefrontTemplate, type VerticalId } from "@/server/verticals";
import { deleteCategoryAction } from "./categories/actions";
import { setProductStockAction } from "./products/actions";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import {
  Table, TableBody, TableCell, TableHead, TableHeader, TableRow,
} from "@/components/ui/table";

/** G9: catalog-wide tools, one row under the header. */
const CATALOG_TOOLS = [
  { href: "/dashboard/menu/bulk", label: "Bulk edit" },
  { href: "/dashboard/menu/import", label: "Import / export" },
  { href: "/dashboard/menu/reviews", label: "Reviews" },
  { href: "/dashboard/menu/demand", label: "Waiting for stock" },
  { href: "/dashboard/menu/archived", label: "Archived" },
];

export default async function MenuPage() {
  // requireMenuPermission redirects to /dashboard/denied when the permission
  // is missing (#172) — no boundary round-trip, nothing to catch here.
  const ctx = await requireMenuPermission();
  const cats = await listCategories(ctx.tenantId);
  const prods = await listProducts(ctx.tenantId);
  const tenant = await getTenantById(ctx.tenantId);
  const caps = getCapabilities(selectStorefrontTemplate(tenant?.vertical as VerticalId));

  return (
    <>
      <PageHeader
        eyebrow="Catalog"
        title="Menu"
        description="Categories and products your customers can order."
        action={
          <Button asChild>
            <Link href="/dashboard/menu/categories/new"><Plus className="size-4" />New category</Link>
          </Button>
        }
      />

      <nav aria-label="Catalog tools" className="mb-5 flex flex-wrap gap-2">
        {CATALOG_TOOLS.map((tool) => (
          <Button key={tool.href} asChild variant="outline" size="sm">
            <Link href={tool.href}>{tool.label}</Link>
          </Button>
        ))}
      </nav>

      {cats.length === 0 ? (
        <EmptyState
          title="No menu yet"
          description="Start with a category — like Pizzas or Drinks — then add products to it."
          action={<Button asChild><Link href="/dashboard/menu/categories/new"><Plus className="size-4" />New category</Link></Button>}
        />
      ) : (
        <div className="space-y-6">
          {cats.map((cat) => {
            const catProds = prods.filter((p) => p.categoryId === cat.id);
            return (
              <Card key={cat.id} className="p-5">
                <div className="flex items-start justify-between gap-3 mb-3">
                  <div>
                    <h2 className="font-display text-lg font-bold text-ink">{cat.nameEn}</h2>
                    <div className="text-sm text-muted-foreground" dir="rtl">{cat.nameAr}</div>
                  </div>
                  <div className="flex gap-2">
                    <Button asChild variant="ghost" size="sm">
                      <Link href={`/dashboard/menu/categories/${cat.id}`}><Pencil className="size-4" />Edit</Link>
                    </Button>
                    {catProds.length === 0 && (
                      <ConfirmActionButton
                        action={deleteCategoryAction.bind(null, cat.id)}
                        label="Delete"
                        size="sm"
                        title={`Delete "${cat.nameEn}"?`}
                        description="This empty category will be removed from your menu."
                        successMessage="Category deleted"
                      />
                    )}
                  </div>
                </div>

                {catProds.length === 0 ? (
                  <p className="text-sm text-muted-foreground py-2">No products in this category yet.</p>
                ) : (
                  <>
                    {/* Mobile: stacked cards */}
                    <ul className="md:hidden space-y-2">
                      {catProds.map((p) => (
                        <li key={p.id} className="rounded-xl border bg-card p-4">
                          <Link
                            href={`/dashboard/menu/products/${p.id}`}
                            className="flex items-center gap-3"
                          >
                            {p.imageUrl
                              ? /* eslint-disable-next-line @next/next/no-img-element */
                                <img src={p.imageUrl} alt="" className="size-12 rounded-md object-cover shrink-0" />
                              : <span className="size-12 rounded-md bg-secondary grid place-items-center shrink-0"><ImageIcon className="size-4 text-muted-foreground" strokeWidth={1.5} /></span>}
                            <div className="min-w-0 flex-1">
                              <div className="font-medium text-ink truncate">{p.nameEn}</div>
                              <div className="font-mono text-sm text-muted-foreground">{Number(p.basePrice).toFixed(2)}</div>
                            </div>
                            <span className={p.isPublished
                              ? "shrink-0 inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium bg-status-ready/15 text-status-ready-fg ring-1 ring-status-ready/30"
                              : "shrink-0 inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium bg-secondary text-muted-foreground"}>
                              {p.isPublished ? "Published" : "Draft"}
                            </span>
                          </Link>
                          {/* The legacy per-product stock box, gated on `variants`
                              rather than `inventory`. `stockTracking` is now an alias
                              of `inventory`, which is on for restaurants too — so
                              gating on it would show every dish a Stock field whose
                              number nothing reads, since a dish deducts through its
                              recipe. Restaurants manage stock on /dashboard/inventory. */}
                          {caps.variants && p.trackStock && (
                            <ToastForm action={setProductStockAction.bind(null, p.id)} successMessage="Stock updated" className="flex items-center gap-1.5 mt-2 pl-[60px]">
                              <Input name="stockQuantity" type="number" min="0" defaultValue={p.stockQuantity ?? ""} className="w-20 h-8" aria-label={`Stock for ${p.nameEn}`} />
                              <SubmitButton variant="outline" size="sm">Set</SubmitButton>
                            </ToastForm>
                          )}
                        </li>
                      ))}
                    </ul>

                    {/* Desktop: table */}
                    <div className="hidden md:block">
                      <Table>
                        <TableHeader>
                          <TableRow>
                            <TableHead className="eyebrow w-14"></TableHead>
                            <TableHead className="eyebrow">Product</TableHead>
                            <TableHead className="eyebrow text-right">Price</TableHead>
                            {caps.variants && <TableHead className="eyebrow">Stock</TableHead>}
                            <TableHead className="eyebrow">Status</TableHead>
                          </TableRow>
                        </TableHeader>
                        <TableBody>
                          {catProds.map((p) => (
                            <TableRow key={p.id}>
                              <TableCell>
                                {p.imageUrl
                                  ? /* eslint-disable-next-line @next/next/no-img-element */
                                    <img src={p.imageUrl} alt="" className="size-10 rounded-md object-cover" />
                                  : <span className="size-10 rounded-md bg-secondary grid place-items-center"><ImageIcon className="size-4 text-muted-foreground" strokeWidth={1.5} /></span>}
                              </TableCell>
                              <TableCell>
                                <Link href={`/dashboard/menu/products/${p.id}`} className="font-medium text-ink hover:underline">{p.nameEn}</Link>
                              </TableCell>
                              <TableCell className="font-mono text-sm text-right">{Number(p.basePrice).toFixed(2)}</TableCell>
                              {caps.variants && (
                                <TableCell>
                                  {p.trackStock && (
                                    <ToastForm action={setProductStockAction.bind(null, p.id)} successMessage="Stock updated" className="flex items-center gap-1.5">
                                      <Input name="stockQuantity" type="number" min="0" defaultValue={p.stockQuantity ?? ""} className="w-20 h-8" aria-label={`Stock for ${p.nameEn}`} />
                                      <SubmitButton variant="outline" size="sm">Set</SubmitButton>
                                    </ToastForm>
                                  )}
                                </TableCell>
                              )}
                              <TableCell>
                                <span className={p.isPublished
                                  ? "inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium bg-status-ready/15 text-status-ready-fg ring-1 ring-status-ready/30"
                                  : "inline-flex rounded-full px-2.5 py-0.5 text-xs font-medium bg-secondary text-muted-foreground"}>
                                  {p.isPublished ? "Published" : "Draft"}
                                </span>
                              </TableCell>
                            </TableRow>
                          ))}
                        </TableBody>
                      </Table>
                    </div>
                  </>
                )}

                <Button asChild variant="outline" size="sm" className="mt-3">
                  <Link href={`/dashboard/menu/products/new?categoryId=${cat.id}`}><Plus className="size-4" />Add product</Link>
                </Button>
              </Card>
            );
          })}
        </div>
      )}
    </>
  );
}
