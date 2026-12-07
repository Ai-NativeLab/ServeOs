import type { Promotion } from "@/server/promotions";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toZonedInput, TIER_ROWS } from "./form";

type Option = { id: string; name: string };
const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const selectClass = "h-9 rounded-md border border-input bg-transparent px-3 text-sm";
const multiClass = "min-h-24 rounded-md border border-input bg-transparent px-2 py-1 text-sm";

/**
 * Every field of a coupon or automatic offer (#225). One form for all four
 * types: fields a type does not use are ignored by the service, and each is
 * labelled with the type it belongs to. Server-rendered on purpose — the
 * rules live in `normalizePromotionInput`, which answers in a toast.
 */
export function PromotionFields({
  promotion, products, categories, branches, timeZone,
}: {
  promotion?: Promotion;
  products: Option[];
  categories: Option[];
  branches: Option[];
  /** The store's IANA timezone: each date shows at its own offset (review #7). */
  timeZone: string;
}) {
  const p = promotion;
  const window = p?.schedule?.[0];
  const channels = p?.channels ?? ["web", "whatsapp", "pos"];
  return (
    <div className="grid gap-4">
      <div className="grid gap-4 md:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor="nameEn">Name (EN)</Label>
          <Input id="nameEn" name="nameEn" required defaultValue={p?.nameEn} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="nameAr">Name (AR)</Label>
          <Input id="nameAr" name="nameAr" dir="rtl" defaultValue={p?.nameAr} />
        </div>
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        <div className="grid gap-1.5">
          <Label htmlFor="code">Coupon code</Label>
          <Input id="code" name="code" className="uppercase" defaultValue={p?.code ?? ""} placeholder="Blank = automatic offer; a code needs 6+ letters or digits" />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="type">Type</Label>
          <select id="type" name="type" defaultValue={p?.type ?? "percentage"} className={selectClass}>
            <option value="percentage">Percentage off</option>
            <option value="fixed">Fixed amount off</option>
            <option value="free_delivery">Free delivery</option>
            <option value="buy_x_get_y">Buy X get Y</option>
            <option value="quantity_tiers">Quantity offer (tiers)</option>
          </select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="value">Value (% or amount; Buy X get Y: % off the reward)</Label>
          <Input id="value" name="value" inputMode="decimal" defaultValue={p?.value ?? ""} />
        </div>
      </div>
      <div className="grid gap-4 md:grid-cols-3">
        <div className="grid gap-1.5">
          <Label htmlFor="buyQuantity">Buy X (Buy X get Y)</Label>
          <Input id="buyQuantity" name="buyQuantity" inputMode="numeric" defaultValue={p?.buyQuantity ?? ""} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="getQuantity">Get Y (Buy X get Y)</Label>
          <Input id="getQuantity" name="getQuantity" inputMode="numeric" defaultValue={p?.getQuantity ?? ""} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="minSubtotal">Minimum order</Label>
          <Input id="minSubtotal" name="minSubtotal" inputMode="decimal" defaultValue={p?.minSubtotal ?? ""} />
        </div>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor="categoryIds">Categories (empty = whole order; Buy X get Y: what to buy)</Label>
          <select id="categoryIds" name="categoryIds" multiple defaultValue={p?.categoryIds ?? []} className={multiClass}>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="productIds">Products</Label>
          <select id="productIds" name="productIds" multiple defaultValue={p?.productIds ?? []} className={multiClass}>
            {products.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="getCategoryIds">Reward categories (Buy X get Y; empty = same items)</Label>
          <select id="getCategoryIds" name="getCategoryIds" multiple defaultValue={p?.getCategoryIds ?? []} className={multiClass}>
            {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="getProductIds">Reward products (Buy X get Y)</Label>
          <select id="getProductIds" name="getProductIds" multiple defaultValue={p?.getProductIds ?? []} className={multiClass}>
            {products.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor="branchIds">Branches (empty = all)</Label>
          <select id="branchIds" name="branchIds" multiple defaultValue={p?.branchIds ?? []} className={multiClass}>
            {branches.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
          </select>
        </div>
        <fieldset className="grid gap-1.5">
          <legend className="text-sm font-medium">Channels</legend>
          {(["web", "whatsapp", "pos"] as const).map((c) => (
            <label key={c} className="flex items-center gap-2 text-sm">
              <input type="checkbox" name="channels" value={c} defaultChecked={channels.includes(c)} />
              {c === "web" ? "Online store" : c === "whatsapp" ? "WhatsApp" : "POS"}
            </label>
          ))}
        </fieldset>
      </div>
      <div className="grid gap-4 md:grid-cols-2">
        <div className="grid gap-1.5">
          <Label htmlFor="startsAt">Starts (store time)</Label>
          <Input id="startsAt" name="startsAt" type="datetime-local" defaultValue={toZonedInput(p?.startsAt ?? null, timeZone)} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="endsAt">Ends (store time)</Label>
          <Input id="endsAt" name="endsAt" type="datetime-local" defaultValue={toZonedInput(p?.endsAt ?? null, timeZone)} />
        </div>
      </div>
      <fieldset className="grid gap-2">
        <legend className="text-sm font-medium">Happy hour (optional weekly window, store time)</legend>
        <div className="flex flex-wrap gap-3">
          {DAYS.map((d, i) => (
            <label key={d} className="flex items-center gap-1.5 text-sm">
              <input type="checkbox" name="scheduleDays" value={i} defaultChecked={window?.days.includes(i) ?? false} />
              {d}
            </label>
          ))}
        </div>
        <div className="flex gap-3">
          <Input aria-label="Window start" name="scheduleStart" type="time" defaultValue={window?.start ?? ""} className="w-32" />
          <Input aria-label="Window end" name="scheduleEnd" type="time" defaultValue={window?.end ?? ""} className="w-32" />
        </div>
      </fieldset>
      <div className="grid gap-4 md:grid-cols-3">
        <div className="grid gap-1.5">
          <Label htmlFor="usageLimit">Total uses (empty = unlimited)</Label>
          <Input id="usageLimit" name="usageLimit" inputMode="numeric" defaultValue={p?.usageLimit ?? ""} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="perCustomerLimit">Uses per customer (coupons only)</Label>
          <Input id="perCustomerLimit" name="perCustomerLimit" inputMode="numeric" defaultValue={p?.perCustomerLimit ?? ""} />
        </div>
        <div className="grid gap-1.5">
          <Label htmlFor="status">Status</Label>
          <select id="status" name="status" defaultValue={p?.status ?? "active"} className={selectClass}>
            <option value="active">Active</option>
            <option value="paused">Paused</option>
          </select>
        </div>
      </div>
      <label className="flex items-center gap-2 text-sm">
        <input type="checkbox" name="cashierMayApply" defaultChecked={p?.cashierMayApply ?? false} />
        Cashiers may apply this code at the till without a manager (coupons only)
      </label>
      <fieldset className="grid gap-2 rounded-md border border-border p-3">
        <legend className="px-1 text-sm font-medium">Quantity offer tiers (Quantity offer only; choose its products above, no code)</legend>
        <select name="tierKind" aria-label="Tier kind" defaultValue={p?.tiers?.[0]?.kind ?? "percent"} className={selectClass}>
          <option value="percent">% off every unit</option>
          <option value="unit_price">Unit price (one product without variants)</option>
        </select>
        {Array.from({ length: TIER_ROWS }, (_, i) => (
          <div key={i} className="grid grid-cols-2 gap-2">
            <Input name={`tierMin_${i}`} aria-label={`Tier ${i + 1}: from quantity`} placeholder="From quantity (2+)" inputMode="numeric" defaultValue={p?.tiers?.[i]?.minQuantity ?? ""} />
            <Input name={`tierValue_${i}`} aria-label={`Tier ${i + 1}: % or unit price`} placeholder="% off or unit price" inputMode="decimal" defaultValue={p?.tiers?.[i]?.value ?? ""} />
          </div>
        ))}
      </fieldset>
    </div>
  );
}
