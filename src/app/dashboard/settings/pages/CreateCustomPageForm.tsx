"use client";
import { useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { createCustomPageAction } from "./actions";

/** Suggests an address from the English title: lower-case words joined by dashes. */
export function slugFromTitle(title: string): string {
  return title.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48).replace(/-+$/g, "");
}

export function CreateCustomPageForm() {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [titleEn, setTitleEn] = useState("");
  const [titleAr, setTitleAr] = useState("");
  const [slug, setSlug] = useState("");
  const [slugEdited, setSlugEdited] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <form
      className="grid gap-3"
      onSubmit={(e) => {
        e.preventDefault();
        startTransition(async () => {
          const res = await createCustomPageAction({ slug, titleEn, titleAr });
          if ("error" in res) {
            setError(res.error);
            toast.error(res.error);
            return;
          }
          router.push(`/dashboard/settings/pages/${res.id}`);
        });
      }}
    >
      <div className="grid gap-2 sm:grid-cols-3">
        <div className="grid gap-1">
          <Label htmlFor="new-title-en">Title (English)</Label>
          <Input
            id="new-title-en" maxLength={80} value={titleEn}
            onChange={(e) => {
              setTitleEn(e.target.value);
              if (!slugEdited) setSlug(slugFromTitle(e.target.value));
            }}
          />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="new-title-ar">Title (Arabic)</Label>
          <Input id="new-title-ar" dir="rtl" maxLength={80} value={titleAr} onChange={(e) => setTitleAr(e.target.value)} />
        </div>
        <div className="grid gap-1">
          <Label htmlFor="new-slug">Address</Label>
          <div className="flex items-center gap-1 text-sm" dir="ltr">
            <span className="text-muted-foreground">/pages/</span>
            <Input
              id="new-slug" maxLength={48} value={slug} required
              onChange={(e) => {
                setSlug(e.target.value.toLowerCase());
                setSlugEdited(true);
              }}
            />
          </div>
        </div>
      </div>
      {error && <p role="alert" className="text-sm text-destructive">{error}</p>}
      <Button type="submit" size="sm" className="justify-self-start" disabled={pending || !slug}>Create page</Button>
    </form>
  );
}
