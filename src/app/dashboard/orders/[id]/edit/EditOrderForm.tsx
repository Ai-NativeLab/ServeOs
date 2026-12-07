"use client";
import { useMemo, useState, useTransition } from "react";
import { useRouter } from "next/navigation";
import { toast } from "sonner";
import { Loader2, Lock, Plus, Trash2 } from "lucide-react";
import type { OrderEditPatch } from "@/server/ordering/edit";
import { toastMessageFor } from "@/lib/errors-client";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Textarea } from "@/components/ui/textarea";
import { editOrderAction } from "./actions";

export type AddableProduct = {
  id: string; name: string; category: string; price: number;
  variants: { id: string; name: string; price: number }[];
  modifierGroups: {
    id: string; name: string; required: boolean; min: number; max: number;
    options: { id: string; name: string; priceDelta: number }[];
  }[];
};

type Line = { id: string; name: string; quantity: number; lineTotal: number };
type Added = { key: number; productId: string; variantId?: string; optionIds: string[]; quantity: number; label: string };

const inputCls =
  "rounded-lg border border-border bg-background px-2.5 py-1.5 text-sm text-ink focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50";

function LockedNote({ children }: { children: React.ReactNode }) {
  return (
    <p className="flex items-start gap-1.5 text-sm text-muted-foreground">
      <Lock className="mt-0.5 size-3.5 shrink-0" strokeWidth={1.5} />{children}
    </p>
  );
}

/**
 * The edit screen sends ONLY what changed. The server re-derives everything
 * that matters — which lines belong to the order, every price, every total —
 * so nothing shown here is trusted; it is a description of intent.
 */
export function EditOrderForm({ orderId, version, items, current, products, areas, locks }: {
  orderId: string;
  /** The order's `updatedAt` when this screen loaded — a save from a stale screen is refused. */
  version: string;
  items: Line[];
  current: {
    fulfillmentType: "pickup" | "delivery"; areaId: string | null; areaName: string | null; deliveryFee: number;
    addressText: string; notes: string; total: number;
  };
  products: AddableProduct[];
  areas: { id: string; name: string; fee: number }[];
  /** Why a section is locked (`null` = editable). */
  locks: { items: string | null; content: string | null; details: string | null; totalLocked: boolean; paymentUnverified: boolean };
}) {
  const router = useRouter();
  const [pending, startTransition] = useTransition();
  const [quantities, setQuantities] = useState<Record<string, number>>(() => Object.fromEntries(items.map((i) => [i.id, i.quantity])));
  const [added, setAdded] = useState<Added[]>([]);
  const [fulfillmentType, setFulfillmentType] = useState(current.fulfillmentType);
  const [areaId, setAreaId] = useState(current.areaId ?? "");
  const [addressText, setAddressText] = useState(current.addressText);
  const [notes, setNotes] = useState(current.notes);

  // The "add an item" row.
  const [pickId, setPickId] = useState("");
  const [pickVariant, setPickVariant] = useState("");
  const [pickOptions, setPickOptions] = useState<string[]>([]);
  const [pickQty, setPickQty] = useState(1);
  const picked = useMemo(() => products.find((p) => p.id === pickId) ?? null, [products, pickId]);

  // The order's own area may have been deactivated since; keep it selectable.
  const areaOptions = useMemo(
    () => (current.areaId && !areas.some((a) => a.id === current.areaId)
      ? [{ id: current.areaId, name: `${current.areaName ?? "Current area"} (no longer active)`, fee: current.deliveryFee }, ...areas]
      : areas),
    [areas, current.areaId, current.areaName, current.deliveryFee],
  );

  const addPicked = () => {
    if (!picked) return;
    if (picked.variants.length > 0 && !pickVariant) { toast.error("Choose a size or variant"); return; }
    const variant = picked.variants.find((v) => v.id === pickVariant);
    const optionNames = picked.modifierGroups.flatMap((g) => g.options).filter((o) => pickOptions.includes(o.id)).map((o) => o.name);
    setAdded((prev) => [...prev, {
      key: Date.now() + prev.length, productId: picked.id, variantId: variant?.id, optionIds: pickOptions,
      quantity: Math.max(1, Math.floor(pickQty) || 1),
      label: [picked.name, variant?.name, ...optionNames].filter(Boolean).join(" · "),
    }]);
    setPickId(""); setPickVariant(""); setPickOptions([]); setPickQty(1);
  };

  const buildPatch = (): OrderEditPatch => {
    const patch: OrderEditPatch = {};
    if (!locks.items) {
      const lines = items.filter((i) => quantities[i.id] !== i.quantity).map((i) => ({ orderItemId: i.id, quantity: quantities[i.id] }));
      if (lines.length > 0) patch.lines = lines;
      if (added.length > 0) {
        patch.addLines = added.map((a) => ({
          productId: a.productId, quantity: a.quantity, selectedOptionIds: a.optionIds, ...(a.variantId ? { variantId: a.variantId } : {}),
        }));
      }
    }
    if (!locks.content) {
      if (fulfillmentType !== current.fulfillmentType) patch.fulfillmentType = fulfillmentType;
      if (fulfillmentType === "delivery" && (areaId || null) !== current.areaId) patch.areaId = areaId || null;
    }
    if (!locks.details) {
      if (fulfillmentType === "delivery" && addressText !== current.addressText) patch.addressText = addressText;
      if (notes !== current.notes) patch.notes = notes;
    }
    return patch;
  };

  const save = () => {
    const patch = buildPatch();
    if (Object.keys(patch).length === 0) { toast.message("Nothing to save"); return; }
    startTransition(async () => {
      try {
        const res = await editOrderAction(orderId, { ...patch, expectedUpdatedAt: version });
        if ("error" in res) {
          toast.error(res.error);
          // Reload the fresh order; the page keys this form by version, so it
          // remounts with the new lines instead of keeping the stale inputs.
          if (res.conflict) router.refresh();
          return;
        }
        toast.success(res.changed ? "Order updated" : "Nothing changed");
        router.push(`/dashboard/orders/${orderId}`);
        router.refresh();
      } catch (err) {
        toast.error(toastMessageFor(err));
      }
    });
  };

  return (
    <div className="space-y-4">
      {locks.totalLocked && !locks.content && (
        <Card className="p-4 text-sm border-status-danger-fg/30 bg-status-danger-fg/5">
          Payment is already confirmed for this order. You can change it only if the total stays {current.total.toFixed(2)}.
        </Card>
      )}
      {locks.paymentUnverified && !locks.content && (
        <Card className="p-4 text-sm border-status-danger-fg/30 bg-status-danger-fg/5">
          The customer sent a transfer for {current.total.toFixed(2)} that is not verified yet. If this edit changes the
          total, the amount to verify in the payments queue changes with it.
        </Card>
      )}

      <Card className="p-5">
        <h2 className="eyebrow text-primary mb-3">Items</h2>
        {locks.items ? <LockedNote>{locks.items}</LockedNote> : null}
        <ul className="space-y-2 mt-2">
          {items.map((i) => {
            const q = quantities[i.id];
            return (
              <li key={i.id} className="flex flex-wrap items-center justify-between gap-2 text-sm">
                <span className={q === 0 ? "line-through text-muted-foreground" : "text-ink"}>{i.name}</span>
                <span className="flex items-center gap-2">
                  <input
                    type="number" min={0} max={9999} step={1} value={q} disabled={Boolean(locks.items)}
                    onChange={(e) => setQuantities((prev) => ({ ...prev, [i.id]: Math.max(0, Math.floor(Number(e.target.value)) || 0) }))}
                    aria-label={`Quantity for ${i.name}`} className={`${inputCls} w-20 text-right`}
                  />
                  {!locks.items && (
                    <Button
                      type="button" variant="ghost" size="sm" aria-label={`Remove ${i.name}`}
                      onClick={() => setQuantities((prev) => ({ ...prev, [i.id]: prev[i.id] === 0 ? i.quantity : 0 }))}
                    >
                      {q === 0 ? "Undo" : <Trash2 className="size-4" strokeWidth={1.5} />}
                    </Button>
                  )}
                </span>
              </li>
            );
          })}
          {added.map((a) => (
            <li key={a.key} className="flex flex-wrap items-center justify-between gap-2 text-sm">
              <span className="text-ink">{a.quantity}× {a.label} <span className="text-xs text-status-ready-fg">new</span></span>
              <Button type="button" variant="ghost" size="sm" aria-label={`Remove ${a.label}`} onClick={() => setAdded((prev) => prev.filter((x) => x.key !== a.key))}>
                <Trash2 className="size-4" strokeWidth={1.5} />
              </Button>
            </li>
          ))}
        </ul>

        {!locks.items && (
          <div className="mt-4 border-t pt-4 space-y-2">
            <h3 className="text-sm font-medium text-ink">Add an item</h3>
            {products.length === 0 ? (
              <p className="text-sm text-muted-foreground">No published products are available at this branch.</p>
            ) : (
              <>
                <div className="flex flex-wrap items-end gap-2">
                  <select
                    value={pickId} aria-label="Product to add" className={`${inputCls} min-w-56`}
                    onChange={(e) => { setPickId(e.target.value); setPickVariant(""); setPickOptions([]); }}
                  >
                    <option value="">Choose a product…</option>
                    {products.map((p) => (
                      <option key={p.id} value={p.id}>{p.category} — {p.name}{p.variants.length === 0 ? ` (${p.price.toFixed(2)})` : ""}</option>
                    ))}
                  </select>
                  {picked && picked.variants.length > 0 && (
                    <select value={pickVariant} onChange={(e) => setPickVariant(e.target.value)} aria-label="Variant" className={inputCls}>
                      <option value="">Choose…</option>
                      {picked.variants.map((v) => <option key={v.id} value={v.id}>{v.name} ({v.price.toFixed(2)})</option>)}
                    </select>
                  )}
                  <input
                    type="number" min={1} max={9999} step={1} value={pickQty} aria-label="Quantity to add"
                    onChange={(e) => setPickQty(Number(e.target.value))} className={`${inputCls} w-20 text-right`}
                  />
                  <Button type="button" variant="outline" size="sm" disabled={!picked} onClick={addPicked}>
                    <Plus className="size-4" strokeWidth={1.5} /> Add
                  </Button>
                </div>
                {picked && picked.variants.length === 0 && picked.modifierGroups.map((g) => (
                  <fieldset key={g.id} className="text-sm">
                    <legend className="text-xs font-medium text-muted-foreground">
                      {g.name}{g.required ? " (required)" : ""} · up to {g.max}
                    </legend>
                    <div className="flex flex-wrap gap-x-4 gap-y-1">
                      {g.options.map((o) => (
                        <label key={o.id} className="inline-flex items-center gap-1.5">
                          <input
                            type="checkbox" checked={pickOptions.includes(o.id)}
                            onChange={(e) => setPickOptions((prev) => e.target.checked ? [...prev, o.id] : prev.filter((x) => x !== o.id))}
                          />
                          {o.name}{o.priceDelta ? ` (+${o.priceDelta.toFixed(2)})` : ""}
                        </label>
                      ))}
                    </div>
                  </fieldset>
                ))}
              </>
            )}
            <p className="text-xs text-muted-foreground">
              Items already on the order keep the price the customer was quoted. New items use today&apos;s price. Totals and stock are recalculated when you save.
            </p>
          </div>
        )}
      </Card>

      <Card className="p-5 space-y-3">
        <h2 className="eyebrow text-primary">Fulfilment</h2>
        {locks.content ? <LockedNote>{locks.content}</LockedNote> : (
          <div className="flex flex-wrap items-center gap-4 text-sm">
            {(["pickup", "delivery"] as const).map((t) => (
              <label key={t} className="inline-flex items-center gap-1.5">
                <input type="radio" name="fulfillmentType" checked={fulfillmentType === t} onChange={() => setFulfillmentType(t)} />
                {t === "pickup" ? "Pickup" : "Delivery"}
              </label>
            ))}
          </div>
        )}
        {fulfillmentType === "delivery" && (
          <>
            <label className="block text-sm">
              <span className="mb-1 block text-xs font-medium text-muted-foreground">Delivery area</span>
              <select value={areaId} onChange={(e) => setAreaId(e.target.value)} disabled={Boolean(locks.content)} className={`${inputCls} min-w-56`}>
                <option value="">Choose an area…</option>
                {areaOptions.map((a) => <option key={a.id} value={a.id}>{a.name} ({a.fee.toFixed(2)})</option>)}
              </select>
            </label>
            <label className="block text-sm">
              <span className="mb-1 block text-xs font-medium text-muted-foreground">Delivery address</span>
              <Textarea value={addressText} onChange={(e) => setAddressText(e.target.value)} rows={2} maxLength={1000} disabled={Boolean(locks.details)} />
            </label>
          </>
        )}
        <label className="block text-sm">
          <span className="mb-1 block text-xs font-medium text-muted-foreground">Customer&apos;s note (the customer sees this)</span>
          <Textarea value={notes} onChange={(e) => setNotes(e.target.value)} rows={2} maxLength={1000} disabled={Boolean(locks.details)} />
        </label>
        {locks.details && <LockedNote>{locks.details}</LockedNote>}
      </Card>

      <div className="flex flex-wrap gap-2">
        <Button type="button" onClick={save} disabled={pending}>
          {pending && <Loader2 className="size-4 animate-spin" />} Save changes
        </Button>
        <Button type="button" variant="outline" disabled={pending} onClick={() => router.push(`/dashboard/orders/${orderId}`)}>
          Discard
        </Button>
      </div>
    </div>
  );
}
