"use client";
import { useRef, useState, useTransition } from "react";
import { ArrowLeft, ArrowRight, Loader2, Star, Trash2, Upload, Plus } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { uploadMediaImage } from "@/components/dashboard/upload-media";
import {
  addProductImageAction, removeProductImageAction, reorderProductImagesAction, setPrimaryProductImageAction,
} from "../actions";

type Img = { id: string; url: string };

/**
 * G9: the product's gallery. Upload goes through /api/media-upload (same
 * limits as every dashboard image); order is changed with buttons rather than
 * drag-and-drop so it works by keyboard and on a phone. The first image is the
 * primary — the one cards, the POS and WhatsApp show.
 */
export function ProductImagesManager({ productId, images, max }: { productId: string; images: Img[]; max: number }) {
  const [pending, startTransition] = useTransition();
  const [uploading, setUploading] = useState(false);
  const [pasted, setPasted] = useState("");
  const fileRef = useRef<HTMLInputElement>(null);
  const full = images.length >= max;

  async function add(url: string) {
    const res = await addProductImageAction(productId, url);
    if (res.error) toast.error(res.error);
    else toast.success("Image added");
  }

  async function onFiles(files: FileList) {
    setUploading(true);
    try {
      for (const file of Array.from(files).slice(0, max - images.length)) {
        try {
          await add(await uploadMediaImage(file, "product"));
        } catch (err) {
          toast.error(err instanceof Error ? err.message : "Upload failed");
        }
      }
    } finally {
      setUploading(false);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  function move(index: number, delta: -1 | 1) {
    const next = images.map((i) => i.id);
    const [id] = next.splice(index, 1);
    next.splice(index + delta, 0, id);
    startTransition(() => reorderProductImagesAction(productId, next));
  }

  return (
    <div className="grid gap-3">
      {images.length === 0 ? (
        <p className="text-sm text-muted-foreground">No images yet. The first image you add is the primary.</p>
      ) : (
        <ol className="grid grid-cols-2 sm:grid-cols-4 gap-3" aria-label="Product images, in display order">
          {images.map((img, i) => (
            <li key={img.id} className="rounded-lg border bg-card p-2 grid gap-2">
              <div className="relative aspect-square overflow-hidden rounded-md bg-secondary">
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img src={img.url} alt={`Image ${i + 1}`} className="size-full object-cover" />
                {i === 0 && (
                  <span className="absolute start-1 top-1 rounded-full bg-primary px-2 py-0.5 text-[11px] font-medium text-primary-foreground">Primary</span>
                )}
              </div>
              <div className="flex flex-wrap items-center justify-between gap-1">
                <span className="flex gap-1">
                  <Button type="button" variant="ghost" size="icon" className="size-8" disabled={pending || i === 0}
                    onClick={() => move(i, -1)} aria-label={`Move image ${i + 1} earlier`}>
                    <ArrowLeft className="size-4" />
                  </Button>
                  <Button type="button" variant="ghost" size="icon" className="size-8" disabled={pending || i === images.length - 1}
                    onClick={() => move(i, 1)} aria-label={`Move image ${i + 1} later`}>
                    <ArrowRight className="size-4" />
                  </Button>
                </span>
                <span className="flex gap-1">
                  {i !== 0 && (
                    <Button type="button" variant="ghost" size="icon" className="size-8" disabled={pending}
                      onClick={() => startTransition(() => setPrimaryProductImageAction(productId, img.id))}
                      aria-label={`Make image ${i + 1} the primary`}>
                      <Star className="size-4" />
                    </Button>
                  )}
                  <Button type="button" variant="ghost" size="icon" className="size-8 text-destructive hover:text-destructive" disabled={pending}
                    onClick={() => startTransition(() => removeProductImageAction(productId, img.id))}
                    aria-label={`Remove image ${i + 1}`}>
                    <Trash2 className="size-4" />
                  </Button>
                </span>
              </div>
            </li>
          ))}
        </ol>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <input
          ref={fileRef}
          type="file"
          multiple
          accept="image/jpeg,image/png,image/webp,image/gif"
          className="hidden"
          onChange={(e) => { if (e.target.files?.length) void onFiles(e.target.files); }}
        />
        <Button type="button" variant="outline" size="sm" disabled={uploading || full} onClick={() => fileRef.current?.click()}>
          {uploading ? <Loader2 className="size-4 animate-spin" /> : <Upload className="size-4" />}
          {uploading ? "Uploading…" : "Upload images"}
        </Button>
        <span className="text-xs text-muted-foreground">
          {images.length} of {max} · JPG, PNG, WebP or GIF · up to 5 MB each
        </span>
      </div>
      <form
        className="flex flex-wrap items-center gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (!pasted.trim()) return;
          startTransition(async () => { await add(pasted.trim()); setPasted(""); });
        }}
      >
        <Input type="url" inputMode="url" placeholder="Or paste an image URL — https://…" value={pasted}
          onChange={(e) => setPasted(e.target.value)} className="max-w-sm" aria-label="Image URL" disabled={full} />
        <Button type="submit" variant="outline" size="sm" disabled={pending || full || !pasted.trim()}>
          <Plus className="size-4" />Add
        </Button>
      </form>
    </div>
  );
}
