"use client";
import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { BulkPreview } from "@/server/catalog/bulk";
import { previewBulkEditAction, applyBulkEditAction } from "./actions";

type P = { id: string; name: string; categoryId: string; price: string; published: boolean };
type Opt = { id: string; name: string };
type Field = "price" | "category" | "published" | "availability";

const selectClass =
  "h-9 rounded-md border border-input bg-transparent px-3 text-sm shadow-xs outline-none focus-visible:ring-2 focus-visible:ring-ring";

export function BulkEditor({ products, categories, branches }: { products: P[]; categories: Opt[]; branches: Opt[] }) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [filter, setFilter] = useState("");
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [field, setField] = useState<Field>("price");
  const [mode, setMode] = useState<"set" | "percent" | "amount">("percent");
  const [value, setValue] = useState("");
  const [categoryId, setCategoryId] = useState(categories[0]?.id ?? "");
  const [published, setPublished] = useState("true");
  const [branchId, setBranchId] = useState(branches[0]?.id ?? "");
  const [available, setAvailable] = useState("false");
  const [preview, setPreview] = useState<BulkPreview | null>(null);

  const visible = useMemo(() => (filter ? products.filter((p) => p.categoryId === filter) : products), [products, filter]);
  const catName = new Map(categories.map((c) => [c.id, c.name]));

  function change() {
    switch (field) {
      case "price": return { field, mode, value: Number(value) };
      case "category": return { field, categoryId };
      case "published": return { field, value: published === "true" };
      case "availability": return { field, branchId, available: available === "true" };
    }
  }

  function toggle(id: string) {
    setPreview(null);
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  const allVisibleSelected = visible.length > 0 && visible.every((p) => selected.has(p.id));

  return (
    <div className="grid gap-6">
      <Card className="p-5 grid gap-4">
        <div className="flex flex-wrap items-end gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="bulk-field">Change</Label>
            <select id="bulk-field" className={selectClass} value={field} onChange={(e) => { setField(e.target.value as Field); setPreview(null); }}>
              <option value="price">Regular price</option>
              <option value="category">Category</option>
              <option value="published">Published / draft</option>
              {branches.length > 0 && <option value="availability">Availability at a branch</option>}
            </select>
          </div>
          {field === "price" && (
            <>
              <div className="grid gap-1.5">
                <Label htmlFor="bulk-mode">How</Label>
                <select id="bulk-mode" className={selectClass} value={mode} onChange={(e) => { setMode(e.target.value as typeof mode); setPreview(null); }}>
                  <option value="percent">Adjust by % (use − to lower)</option>
                  <option value="amount">Adjust by amount (use − to lower)</option>
                  <option value="set">Set to</option>
                </select>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="bulk-value">{mode === "percent" ? "Percent" : "Amount"}</Label>
                <Input id="bulk-value" type="number" step="0.01" className="w-32" value={value} onChange={(e) => { setValue(e.target.value); setPreview(null); }} />
              </div>
            </>
          )}
          {field === "category" && (
            <div className="grid gap-1.5">
              <Label htmlFor="bulk-cat">Move to</Label>
              <select id="bulk-cat" className={selectClass} value={categoryId} onChange={(e) => { setCategoryId(e.target.value); setPreview(null); }}>
                {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
              </select>
            </div>
          )}
          {field === "published" && (
            <div className="grid gap-1.5">
              <Label htmlFor="bulk-pub">Set to</Label>
              <select id="bulk-pub" className={selectClass} value={published} onChange={(e) => { setPublished(e.target.value); setPreview(null); }}>
                <option value="true">Published</option>
                <option value="false">Draft</option>
              </select>
            </div>
          )}
          {field === "availability" && (
            <>
              <div className="grid gap-1.5">
                <Label htmlFor="bulk-branch">Branch</Label>
                <select id="bulk-branch" className={selectClass} value={branchId} onChange={(e) => { setBranchId(e.target.value); setPreview(null); }}>
                  {branches.map((b) => <option key={b.id} value={b.id}>{b.name}</option>)}
                </select>
              </div>
              <div className="grid gap-1.5">
                <Label htmlFor="bulk-avail">Set to</Label>
                <select id="bulk-avail" className={selectClass} value={available} onChange={(e) => { setAvailable(e.target.value); setPreview(null); }}>
                  <option value="false">Unavailable</option>
                  <option value="true">Available</option>
                </select>
              </div>
            </>
          )}
          <Button
            type="button"
            disabled={pending || selected.size === 0 || (field === "price" && value.trim() === "")}
            onClick={() => startTransition(async () => {
              const res = await previewBulkEditAction([...selected], change());
              if (res.error) toast.error(res.error);
              setPreview(res.preview ?? null);
            })}
          >
            Preview {selected.size > 0 ? `(${selected.size})` : ""}
          </Button>
        </div>
      </Card>

      {preview && (
        <Card className="p-5">
          <h2 className="eyebrow text-primary mb-3">Preview</h2>
          {preview.errorCount > 0 && (
            <p role="alert" className="mb-3 text-sm text-destructive">
              {preview.errorCount} product{preview.errorCount === 1 ? "" : "s"} cannot take this change. Deselect them or change the value, then preview again.
            </p>
          )}
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="eyebrow">Product</TableHead>
                <TableHead className="eyebrow">Before</TableHead>
                <TableHead className="eyebrow">After</TableHead>
                <TableHead className="eyebrow">Problem</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {preview.rows.map((r) => (
                <TableRow key={r.productId}>
                  <TableCell>{r.name}</TableCell>
                  <TableCell className="font-mono text-sm">{r.before}</TableCell>
                  <TableCell className="font-mono text-sm">{r.after}</TableCell>
                  <TableCell className="text-sm">
                    {r.error && <span className="text-destructive">{r.error}</span>}
                    {r.warnings.map((w) => <span key={w} className="block text-muted-foreground">{w}</span>)}
                  </TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          <Button
            className="mt-4"
            disabled={pending || preview.errorCount > 0}
            onClick={() => startTransition(async () => {
              const res = await applyBulkEditAction([...selected], change(), preview.catalogVersion);
              if (res.error) {
                toast.error(res.error);
                return;
              }
              toast.success(`Updated ${res.updated} product${res.updated === 1 ? "" : "s"}`);
              setPreview(null);
              setSelected(new Set());
              router.refresh();
            })}
          >
            Apply to {preview.rows.length} product{preview.rows.length === 1 ? "" : "s"}
          </Button>
        </Card>
      )}

      <Card className="p-5">
        <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
          <label className="flex items-center gap-2 text-sm">
            <input
              type="checkbox"
              className="size-4 accent-(--color-primary)"
              checked={allVisibleSelected}
              onChange={() => {
                setPreview(null);
                setSelected((prev) => {
                  const next = new Set(prev);
                  for (const p of visible) {
                    if (allVisibleSelected) next.delete(p.id);
                    else next.add(p.id);
                  }
                  return next;
                });
              }}
            />
            Select all shown
          </label>
          <select aria-label="Filter by category" className={selectClass} value={filter} onChange={(e) => setFilter(e.target.value)}>
            <option value="">All categories</option>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <ul className="divide-y rounded-lg border">
          {visible.map((p) => (
            <li key={p.id}>
              <label className="flex items-center gap-3 px-3 py-2 text-sm">
                <input type="checkbox" className="size-4 accent-(--color-primary)" checked={selected.has(p.id)} onChange={() => toggle(p.id)} />
                <span className="flex-1 min-w-0 truncate text-ink">{p.name}</span>
                <span className="hidden sm:inline text-muted-foreground">{catName.get(p.categoryId)}</span>
                <span className="font-mono">{Number(p.price).toFixed(2)}</span>
                <span className="w-16 text-end text-xs text-muted-foreground">{p.published ? "Published" : "Draft"}</span>
              </label>
            </li>
          ))}
        </ul>
      </Card>
    </div>
  );
}
