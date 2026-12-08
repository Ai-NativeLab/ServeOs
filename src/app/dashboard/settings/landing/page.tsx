import Link from "next/link";
import { requireStorefrontDesignPermission } from "../theme-permission";
import { listLandingPages, landingPagesEnabled, type LandingStatus } from "@/server/landing";
import { getPublishedMenu } from "@/server/catalog/service";
import { buildTenantUrl } from "@/lib/urls";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { Card } from "@/components/ui/card";
import { Badge } from "@/components/ui/badge";
import { CreateLandingForm } from "./CreateLandingForm";
import { DuplicateLandingButton } from "./DuplicateLandingButton";

const STATUS: Record<LandingStatus, string> = {
  draft: "Not published",
  published: "Published",
  changed: "Published · unpublished changes",
};

export default async function LandingPagesSettingsPage() {
  const { tenantId, tenant } = await requireStorefrontDesignPermission();
  const [pages, menu, enabled] = await Promise.all([listLandingPages(tenantId), getPublishedMenu(tenantId), landingPagesEnabled(tenantId)]);
  // Prescription-only medicines are never advertised on a landing page.
  const products = menu.categories.flatMap((c) => c.products).filter((p) => !p.requiresPrescription)
    .map((p) => ({ id: p.id, name: p.nameEn || p.nameAr, nameEn: p.nameEn }));

  return (
    <>
      <PageHeader
        title="Landing pages"
        description="One product, its own page and address, with the order form on the page — for ads and social posts."
      />
      <Card className="p-4" data-testid="landing-list">
        {pages.length === 0 ? (
          <p className="text-sm text-muted-foreground">No landing pages yet.</p>
        ) : (
          <ul>
            {pages.map((p) => (
              <li key={p.id} className="flex flex-wrap items-center justify-between gap-3 border-b py-3 last:border-b-0">
                <div className="grid gap-0.5">
                  <span className="font-medium">{p.titleEn || p.titleAr || p.productName || p.slug}</span>
                  <a className="text-xs text-muted-foreground underline" dir="ltr" href={buildTenantUrl(tenant.slug, `/lp/${p.slug}`)} target="_blank" rel="noreferrer">/lp/{p.slug}</a>
                  <span className="text-xs text-muted-foreground">{p.productName || "Product deleted"}</span>
                </div>
                <div className="flex flex-wrap items-center gap-3 text-sm">
                  <span data-testid={`landing-views-${p.slug}`}>{p.views} {p.views === 1 ? "view" : "views"}</span>
                  <span data-testid={`landing-orders-${p.slug}`}>{p.orders} {p.orders === 1 ? "order" : "orders"}</span>
                  <Badge variant={p.status === "published" ? "default" : "secondary"}>{STATUS[p.status]}</Badge>
                  {p.blocked === "needs_product" && (
                    <Badge variant="destructive" data-testid={`landing-blocked-${p.slug}`}>Needs a product — its product was deleted</Badge>
                  )}
                  {p.blocked === "prescription" && (
                    <Badge variant="destructive" data-testid={`landing-blocked-${p.slug}`}>Not shown: prescription-only product</Badge>
                  )}
                  <Link className="font-medium underline" href={`/dashboard/settings/landing/${p.id}`}>Edit</Link>
                  {enabled && <DuplicateLandingButton id={p.id} />}
                </div>
              </li>
            ))}
          </ul>
        )}
      </Card>
      <Card className="mt-4 p-4">
        <h2 className="text-sm font-semibold">New landing page</h2>
        <div className="mt-3">
          {enabled ? <CreateLandingForm products={products} /> : (
            <p className="text-sm text-muted-foreground">Landing pages are not available for this type of store.</p>
          )}
        </div>
      </Card>
    </>
  );
}
