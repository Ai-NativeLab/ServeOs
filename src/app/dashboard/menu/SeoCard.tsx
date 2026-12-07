import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { updateCatalogSeoAction } from "./seo-actions";
import type { CatalogSlugKind } from "@/server/seo/schema";

/** G2: the item's link, as shoppers and search engines see it. */
type SeoText = { seoTitleEn: string | null; seoTitleAr: string | null; seoDescriptionEn: string | null; seoDescriptionAr: string | null };

export function SeoCard({ kind, id, slug, text }: { kind: CatalogSlugKind; id: string; slug: string; text: SeoText }) {
  const prefix = kind === "product" ? "/p/" : "/c/";
  return (
    <Card className="p-5 max-w-2xl mb-6">
      <h2 className="font-semibold mb-3">Search and sharing</h2>
      <ToastForm action={updateCatalogSeoAction.bind(null, kind, id)} successMessage="Link saved" className="grid gap-4">
        <div className="grid gap-1.5">
          <Label htmlFor="slug">Link</Label>
          <div className="flex items-center gap-1 font-mono text-sm">
            <span className="text-muted-foreground">{prefix}</span>
            <Input id="slug" name="slug" defaultValue={slug} required pattern="[a-z0-9]+(-[a-z0-9]+)*" maxLength={80} className="font-mono" />
          </div>
          <p className="text-xs text-muted-foreground">
            Lower-case letters, digits and hyphens. Changing it keeps the old link working — it forwards here.
          </p>
        </div>
        <p className="text-xs text-muted-foreground">
          Optional. Search results and link previews use the name and description unless you write your own here.
        </p>
        <div className="grid md:grid-cols-2 gap-4">
          <div className="grid gap-1.5">
            <Label htmlFor="seoTitleEn">Title (EN)</Label>
            <Input id="seoTitleEn" name="seoTitleEn" defaultValue={text.seoTitleEn ?? ""} maxLength={70} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="seoTitleAr">Title (AR)</Label>
            <Input id="seoTitleAr" name="seoTitleAr" defaultValue={text.seoTitleAr ?? ""} maxLength={70} dir="rtl" />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="seoDescriptionEn">Description (EN)</Label>
            <Input id="seoDescriptionEn" name="seoDescriptionEn" defaultValue={text.seoDescriptionEn ?? ""} maxLength={160} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="seoDescriptionAr">Description (AR)</Label>
            <Input id="seoDescriptionAr" name="seoDescriptionAr" defaultValue={text.seoDescriptionAr ?? ""} maxLength={160} dir="rtl" />
          </div>
        </div>
        <div><SubmitButton>Save</SubmitButton></div>
      </ToastForm>
    </Card>
  );
}
