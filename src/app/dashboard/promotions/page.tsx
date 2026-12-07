import Link from "next/link";
import { Plus } from "lucide-react";
import { requirePromotionsPermission } from "../promotions-permission";
import { listPromotions } from "@/server/promotions";
import { listCategories, listProducts } from "@/server/catalog/service";
import { listBranches } from "@/server/branches/service";
import { createPromotionAction, setPromotionStatusAction, deletePromotionAction } from "./actions";
import { PromotionFields } from "./PromotionFields";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { EmptyState } from "@/components/dashboard/EmptyState";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";

const TYPE_LABEL = { percentage: "% off", fixed: "Amount off", free_delivery: "Free delivery", buy_x_get_y: "Buy X get Y", quantity_tiers: "Quantity offer" } as const;

export default async function PromotionsPage() {
  const ctx = await requirePromotionsPermission();
  const [promotions, categories, products, branches] = await Promise.all([
    listPromotions(ctx.tenantId),
    listCategories(ctx.tenantId),
    listProducts(ctx.tenantId),
    listBranches(ctx.tenantId),
  ]);

  return (
    <>
      <PageHeader
        eyebrow="Storefront"
        title="Promotions"
        description="Coupon codes and automatic offers for the online store, WhatsApp and the POS."
        action={
          <span className="flex gap-4">
            <Link href="/dashboard/promotions/conversion" className="text-sm font-medium text-primary hover:underline">Conversion tools →</Link>
            <Link href="/dashboard/analytics/financial" className="text-sm font-medium text-primary hover:underline">Usage report →</Link>
          </span>
        }
      />

      {promotions.length === 0 ? (
        <EmptyState title="No promotions yet" description="Create a coupon code or an automatic offer below." />
      ) : (
        <div className="mb-6 grid gap-3 md:grid-cols-2">
          {promotions.map((p) => (
            <Card key={p.id} className="min-w-0 p-4">
              <div className="flex items-start justify-between gap-2">
                <div className="min-w-0">
                  <div className="truncate font-medium text-ink">{p.nameEn}</div>
                  <div className="text-xs text-muted-foreground">
                    {p.code ? <span className="font-mono">{p.code}</span> : "Automatic"} · {TYPE_LABEL[p.type]}
                    {p.value && p.type !== "free_delivery" ? ` · ${p.value}${p.type === "fixed" ? "" : "%"}` : ""}
                    {p.type === "buy_x_get_y" ? ` · buy ${p.buyQuantity} get ${p.getQuantity}` : ""}
                    {p.type === "quantity_tiers" && p.tiers ? ` · ${p.tiers.map((t) => `${t.minQuantity}+: ${t.value}${t.kind === "percent" ? "%" : " each"}`).join(", ")}` : ""}
                  </div>
                  <div className="mt-1 text-xs text-muted-foreground" data-testid="usage">
                    Used {p.usageCount}{p.usageLimit !== null ? ` of ${p.usageLimit}` : ""} time{p.usageCount === 1 ? "" : "s"}
                  </div>
                </div>
                <span className={p.status === "active"
                  ? "inline-flex shrink-0 rounded-full bg-status-ready/15 px-2.5 py-0.5 text-xs font-medium text-status-ready-fg ring-1 ring-status-ready/30"
                  : "inline-flex shrink-0 rounded-full bg-secondary px-2.5 py-0.5 text-xs font-medium text-muted-foreground"}>
                  {p.status === "active" ? "Active" : "Paused"}
                </span>
              </div>
              <div className="mt-3 flex flex-wrap gap-1.5">
                <Link href={`/dashboard/promotions/${p.id}`} className="inline-flex h-8 items-center rounded-md border border-border px-3 text-sm">Edit</Link>
                <ToastForm
                  action={setPromotionStatusAction.bind(null, p.id, p.status === "active" ? "paused" : "active")}
                  successMessage={p.status === "active" ? "Promotion paused" : "Promotion resumed"}
                >
                  <SubmitButton variant="outline" size="sm">{p.status === "active" ? "Pause" : "Resume"}</SubmitButton>
                </ToastForm>
                <ConfirmActionButton
                  action={deletePromotionAction.bind(null, p.id)}
                  label="Delete" size="sm"
                  title="Delete this promotion?"
                  description="It stops applying immediately. Past orders keep their record of it, and its code can be issued again."
                  successMessage="Promotion deleted"
                />
              </div>
            </Card>
          ))}
        </div>
      )}

      <Card className="max-w-3xl p-5">
        <h2 className="eyebrow mb-3 text-primary">New promotion</h2>
        <ToastForm action={createPromotionAction} successMessage="Promotion created" className="grid gap-4">
          <PromotionFields
            timeZone={ctx.tenant.timezone}
            categories={categories.map((c) => ({ id: c.id, name: c.nameEn }))}
            products={products.map((c) => ({ id: c.id, name: c.nameEn }))}
            branches={branches.map((b) => ({ id: b.id, name: b.name }))}
          />
          <div><SubmitButton><Plus className="size-4" />Create promotion</SubmitButton></div>
        </ToastForm>
      </Card>
    </>
  );
}
