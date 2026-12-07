"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { slugFromTitle } from "../pages/CreateCustomPageForm";
import { createLandingAction } from "./actions";

/** Pick a product, get a page: its address defaults to the product's English name. */
export function CreateLandingForm({ products }: { products: { id: string; name: string; nameEn: string }[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [productId, setProductId] = useState("");
  const [slug, setSlug] = useState("");
  const [error, setError] = useState<string | null>(null);

  if (products.length === 0) {
    return <p className="text-sm text-muted-foreground">Publish a product first — a landing page sells one of your published products.</p>;
  }

  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        startTransition(async () => {
          const res = await createLandingAction({ productId, slug });
          if ("error" in res) {
            setError(res.error);
            toast.error(res.error);
            return;
          }
          router.push(`/dashboard/settings/landing/${res.id}`);
        });
      }}
    >
      <div className="grid gap-2 sm:grid-cols-2">
        <div className="grid gap-1">
          <Label htmlFor="landing-product">Product</Label>
          <select
            id="landing-product" required className="h-9 rounded-md border bg-background px-2 text-sm" value={productId}
            onChange={(e) => {
              setProductId(e.target.value);
              const p = products.find((x) => x.id === e.target.value);
              if (p) setSlug(slugFromTitle(p.nameEn) || slug);
            }}
          >
            <option value="">Choose a product…</option>
            {products.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
          </select>
        </div>
        <div className="grid gap-1">
          <Label htmlFor="landing-slug">Address</Label>
          <div className="flex items-center gap-1 text-sm" dir="ltr">
            <span className="text-muted-foreground">/lp/</span>
            <Input id="landing-slug" required maxLength={48} value={slug} onChange={(e) => setSlug(e.target.value.toLowerCase())} />
          </div>
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button type="submit" size="sm" className="justify-self-start" disabled={pending || !productId || !slug}>Create landing page</Button>
    </form>
  );
}
