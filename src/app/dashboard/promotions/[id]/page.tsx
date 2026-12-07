import { notFound } from "next/navigation";
import { requirePromotionsPermission } from "../../promotions-permission";
import { getPromotion, PromotionNotFoundError } from "@/server/promotions";
import { listCategories, listProducts } from "@/server/catalog/service";
import { listBranches } from "@/server/branches/service";
import { updatePromotionAction } from "../actions";
import { PromotionFields } from "../PromotionFields";
import { tzOffsetMinutes } from "../form";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";

export default async function EditPromotionPage({ params }: { params: Promise<{ id: string }> }) {
  const ctx = await requirePromotionsPermission();
  const { id } = await params;
  const promotion = await getPromotion(ctx.tenantId, id).catch((e) => {
    if (e instanceof PromotionNotFoundError) notFound();
    throw e;
  });
  const [categories, products, branches] = await Promise.all([
    listCategories(ctx.tenantId), listProducts(ctx.tenantId), listBranches(ctx.tenantId),
  ]);
  return (
    <>
      <PageHeader eyebrow="Promotions" title={promotion.nameEn} description={`Used ${promotion.usageCount} time${promotion.usageCount === 1 ? "" : "s"}${promotion.usageLimit !== null ? ` of ${promotion.usageLimit}` : ""}.`} />
      <Card className="max-w-3xl p-5">
        <ToastForm action={updatePromotionAction.bind(null, promotion.id)} successMessage="Promotion saved" className="grid gap-4">
          <PromotionFields
            promotion={promotion}
            tzOffsetMinutes={tzOffsetMinutes(ctx.tenant.timezone, new Date())}
            categories={categories.map((c) => ({ id: c.id, name: c.nameEn }))}
            products={products.map((c) => ({ id: c.id, name: c.nameEn }))}
            branches={branches.map((b) => ({ id: b.id, name: b.name }))}
          />
          <div><SubmitButton>Save</SubmitButton></div>
        </ToastForm>
      </Card>
    </>
  );
}
