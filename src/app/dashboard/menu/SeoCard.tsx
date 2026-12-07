import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { updateCatalogSeoAction } from "./seo-actions";
import type { CatalogSlugKind } from "@/server/seo/schema";

/** G2: the item's link, as shoppers and search engines see it. */
export function SeoCard({ kind, id, slug }: { kind: CatalogSlugKind; id: string; slug: string }) {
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
        <div><SubmitButton>Save</SubmitButton></div>
      </ToastForm>
    </Card>
  );
}
