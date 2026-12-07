"use client";
import { useRef, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import type { ImportPreview } from "@/server/catalog/import-export";
import { previewImportAction, applyImportAction } from "./actions";

export function ImportForm() {
  const router = useRouter();
  const fileRef = useRef<HTMLInputElement>(null);
  const [pending, startTransition] = useTransition();
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [onlyErrors, setOnlyErrors] = useState(false);

  function form(): FormData | null {
    const file = fileRef.current?.files?.[0];
    if (!file) {
      toast.error("Choose a CSV file");
      return null;
    }
    const fd = new FormData();
    fd.set("file", file);
    return fd;
  }

  const rows = preview ? (onlyErrors ? preview.rows.filter((r) => r.action === "error") : preview.rows) : [];

  return (
    <div className="grid gap-6">
      <Card className="p-5 flex flex-wrap items-center gap-3">
        <input ref={fileRef} type="file" accept=".csv,text/csv" aria-label="CSV file" className="text-sm" onChange={() => setPreview(null)} />
        <Button
          type="button"
          disabled={pending}
          onClick={() => {
            const fd = form();
            if (!fd) return;
            startTransition(async () => {
              const res = await previewImportAction(fd);
              if (res.error) toast.error(res.error);
              setPreview(res.preview ?? null);
            });
          }}
        >
          Preview
        </Button>
      </Card>

      {preview && (
        <Card className="p-5">
          <div className="flex flex-wrap items-center justify-between gap-3 mb-3">
            <p className="text-sm">
              <span className="font-medium text-ink">{preview.creates}</span> to create ·{" "}
              <span className="font-medium text-ink">{preview.updates}</span> to update ·{" "}
              <span className={preview.errorCount ? "font-medium text-destructive" : "font-medium text-ink"}>{preview.errorCount}</span> rows with errors
            </p>
            <label className="flex items-center gap-2 text-sm">
              <input type="checkbox" className="size-4" checked={onlyErrors} onChange={(e) => setOnlyErrors(e.target.checked)} />
              Show only rows with errors
            </label>
          </div>
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead className="eyebrow">Line</TableHead>
                <TableHead className="eyebrow">SKU</TableHead>
                <TableHead className="eyebrow">Name</TableHead>
                <TableHead className="eyebrow">Action</TableHead>
                <TableHead className="eyebrow">Errors</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.slice(0, 500).map((r) => (
                <TableRow key={r.line}>
                  <TableCell className="font-mono text-xs">{r.line}</TableCell>
                  <TableCell className="font-mono text-xs">{r.sku}</TableCell>
                  <TableCell>{r.name}</TableCell>
                  <TableCell className={r.action === "error" ? "text-destructive" : ""}>{r.action}</TableCell>
                  <TableCell className="text-sm text-destructive">{r.errors.join("; ")}</TableCell>
                </TableRow>
              ))}
            </TableBody>
          </Table>
          {rows.length > 500 && <p className="mt-2 text-xs text-muted-foreground">Showing the first 500 rows.</p>}
          <Button
            className="mt-4"
            disabled={pending || preview.errorCount > 0 || preview.creates + preview.updates === 0}
            onClick={() => {
              const fd = form();
              if (!fd) return;
              fd.set("catalogVersion", String(preview.catalogVersion));
              startTransition(async () => {
                const res = await applyImportAction(fd);
                if (res.error) {
                  toast.error(res.error);
                  return;
                }
                toast.success(`Imported: ${res.created} created, ${res.updated} updated`);
                setPreview(null);
                router.refresh();
              });
            }}
          >
            Import all rows
          </Button>
        </Card>
      )}
    </div>
  );
}
