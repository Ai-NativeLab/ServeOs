import Link from "next/link";
import { requirePromotionsPermission } from "../../promotions-permission";
import { listProducts, listVariants } from "@/server/catalog";
import { listBundles } from "@/server/catalog/bundles";
import { getConversionSettings, listRelatedProducts, conversionUptake } from "@/server/conversion";
import { setBundleAction, removeBundleAction, setRelatedAction, updateConversionSettingsAction } from "./actions";
import { BUNDLE_ROWS } from "./form";
import { PageHeader } from "@/components/dashboard/PageHeader";
import { ToastForm } from "@/components/dashboard/ToastForm";
import { SubmitButton } from "@/components/dashboard/SubmitButton";
import { ConfirmActionButton } from "@/components/dashboard/ConfirmActionButton";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

const selectClass = "h-9 rounded-md border border-input bg-transparent px-3 text-sm";
const multiClass = "min-h-24 rounded-md border border-input bg-transparent px-2 py-1 text-sm";
const PERIODS = [7, 30, 90];

/**
 * Conversion tools (conversion spec §7): bundles, cross-sell, the
 * post-purchase and exit offers, honest urgency — and what each brought in.
 * Quantity offers are promotions (type "Quantity offer") on the Promotions page.
 */
export default async function ConversionPage({ searchParams }: { searchParams: Promise<{ days?: string }> }) {
  const ctx = await requirePromotionsPermission();
  const days = PERIODS.includes(Number((await searchParams).days)) ? Number((await searchParams).days) : 30;
  const to = new Date();
  const from = new Date(to.getTime() - days * 86_400_000);
  const [products, bundles, related, settings, uptake] = await Promise.all([
    listProducts(ctx.tenantId),
    listBundles(ctx.tenantId),
    listRelatedProducts(ctx.tenantId),
    getConversionSettings(ctx.tenantId),
    conversionUptake(ctx.tenantId, from, to),
  ]);
  const variants = (await Promise.all(products.map(async (p) => ({ p, vs: await listVariants(ctx.tenantId, p.id) }))));
  const componentOptions = variants.flatMap(({ p, vs }) =>
    vs.length === 0 ? [{ value: p.id, name: p.nameEn }] : vs.map((v) => ({ value: `${p.id}:${v.id}`, name: `${p.nameEn} — ${v.nameEn}` })));
  const nameOf = (id: string) => products.find((p) => p.id === id)?.nameEn ?? "(deleted)";

  return (
    <>
      <PageHeader
        eyebrow="Storefront"
        title="Conversion tools"
        description="Bundles, suggestions, one-time offers and honest urgency. Every element shoppers see comes from a real record of your store."
        action={<Link href="/dashboard/promotions" className="text-sm font-medium text-primary hover:underline">Promotions and quantity offers →</Link>}
      />

      <Card className="mb-6 max-w-3xl p-5" data-testid="uptake">
        <div className="mb-3 flex items-center justify-between gap-2">
          <h2 className="eyebrow text-primary">Uptake — last {days} days</h2>
          <div className="flex gap-2 text-sm">
            {PERIODS.map((d) => <Link key={d} href={`?days=${d}`} className={d === days ? "font-semibold" : "text-muted-foreground hover:underline"}>{d}d</Link>)}
          </div>
        </div>
        <table className="w-full text-sm">
          <tbody>
            <tr><td className="py-1">Quantity offers</td><td className="text-end">{uptake.quantityOffers.orders} orders · {uptake.quantityOffers.discount} off</td></tr>
            <tr><td className="py-1">Bundles</td><td className="text-end">{uptake.bundles.sold} sold in {uptake.bundles.orders} orders · {uptake.bundles.discount} off</td></tr>
            <tr><td className="py-1">Cross-sell</td><td className="text-end">{uptake.crossSell.adds} items added in {uptake.crossSell.orders} orders</td></tr>
            <tr><td className="py-1">Post-purchase offer</td><td className="text-end">{uptake.postPurchase.orders} orders · {uptake.postPurchase.revenue}</td></tr>
            <tr><td className="py-1">Exit offer{uptake.exitOffer.code ? ` (${uptake.exitOffer.code})` : ""}</td><td className="text-end">{uptake.exitOffer.orders} orders · {uptake.exitOffer.discount} off</td></tr>
          </tbody>
        </table>
        <p className="mt-2 text-xs text-muted-foreground">Cancelled and rejected orders are left out. The low-stock badge, countdown and recently-ordered popup record no views, so they are not measured.</p>
      </Card>

      <Card className="mb-6 max-w-3xl p-5">
        <h2 className="eyebrow mb-1 text-primary">Bundles</h2>
        <p className="mb-3 text-sm text-muted-foreground">A bundle is a product (create it in the menu with the bundle price, stock tracking off) whose components are what is sold: stock, recipes and tax lines are the components&apos;, and the saving is shared across them. A bundle never costs more than its parts.</p>
        {bundles.length > 0 && (
          <ul className="mb-4 grid gap-2">
            {bundles.map((b) => (
              <li key={b.bundleProductId} className="flex items-center justify-between gap-2 text-sm">
                <span><span className="font-medium">{nameOf(b.bundleProductId)}</span> = {b.components.map((c) => `${c.quantity} × ${nameOf(c.productId)}`).join(" + ")}</span>
                <ConfirmActionButton action={removeBundleAction.bind(null, b.bundleProductId)} label="Remove" size="sm"
                  title="Stop selling this as a bundle?" description="The product stays in the menu and sells on its own at its price." successMessage="Bundle removed" />
              </li>
            ))}
          </ul>
        )}
        <ToastForm action={setBundleAction} successMessage="Bundle saved" className="grid gap-3">
          <div className="grid gap-1.5">
            <Label htmlFor="bundleProductId">Bundle product</Label>
            <select id="bundleProductId" name="bundleProductId" required className={selectClass}>
              {products.map((p) => <option key={p.id} value={p.id}>{p.nameEn} ({p.basePrice})</option>)}
            </select>
          </div>
          {Array.from({ length: BUNDLE_ROWS }, (_, i) => (
            <div key={i} className="grid grid-cols-[1fr_6rem] gap-2">
              <select name={`component_${i}`} aria-label={`Component ${i + 1}`} className={selectClass} defaultValue="">
                <option value="">—</option>
                {componentOptions.map((o) => <option key={o.value} value={o.value}>{o.name}</option>)}
              </select>
              <Input name={`quantity_${i}`} aria-label={`Quantity ${i + 1}`} inputMode="numeric" defaultValue="1" />
            </div>
          ))}
          <div><SubmitButton>Save bundle</SubmitButton></div>
        </ToastForm>
      </Card>

      <Card className="mb-6 max-w-3xl p-5">
        <h2 className="eyebrow mb-1 text-primary">Cross-sell</h2>
        <p className="mb-3 text-sm text-muted-foreground">Shown as &quot;Goes well with&quot; on a product and in the cart.</p>
        {Object.keys(related).length > 0 && (
          <ul className="mb-4 grid gap-1 text-sm">
            {Object.entries(related).map(([id, ids]) => <li key={id}><span className="font-medium">{nameOf(id)}</span> → {ids.map(nameOf).join(", ")}</li>)}
          </ul>
        )}
        <ToastForm action={setRelatedAction} successMessage="Related products saved" className="grid gap-3 md:grid-cols-2">
          <div className="grid gap-1.5">
            <Label htmlFor="productId">Product</Label>
            <select id="productId" name="productId" required className={selectClass}>
              {products.map((p) => <option key={p.id} value={p.id}>{p.nameEn}</option>)}
            </select>
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="relatedIds">Goes well with (up to 8; none = clear)</Label>
            <select id="relatedIds" name="relatedIds" multiple className={multiClass}>
              {products.map((p) => <option key={p.id} value={p.id}>{p.nameEn}</option>)}
            </select>
          </div>
          <div><SubmitButton>Save related products</SubmitButton></div>
        </ToastForm>
        <ToastForm action={updateConversionSettingsAction} successMessage="Saved" className="mt-4 flex flex-wrap items-center gap-3 text-sm">
          <input type="hidden" name="section" value="crossSell" />
          <label className="flex items-center gap-2">
            <input type="checkbox" name="oftenBoughtTogether" defaultChecked={settings.crossSell.oftenBoughtTogether} />
            When a product has none, suggest what is often bought with it in completed orders (last 90 days)
          </label>
          <SubmitButton variant="outline" size="sm">Save</SubmitButton>
        </ToastForm>
      </Card>

      <Card className="mb-6 max-w-3xl p-5">
        <h2 className="eyebrow mb-1 text-primary">Post-purchase offer</h2>
        <p className="mb-3 text-sm text-muted-foreground">Shown once on the order confirmation page for 15 minutes while the order is pending. Accepting places a second order linked to the first, delivered with it (no second delivery fee).</p>
        <ToastForm action={updateConversionSettingsAction} successMessage="Saved" className="grid gap-3 md:grid-cols-3">
          <input type="hidden" name="section" value="postPurchase" />
          <label className="flex items-center gap-2 text-sm md:col-span-3">
            <input type="checkbox" name="enabled" defaultChecked={settings.postPurchase.enabled} /> On
          </label>
          <select name="productId" aria-label="Product to offer" className={selectClass} defaultValue={settings.postPurchase.productId ?? ""}>
            <option value="">—</option>
            {products.map((p) => <option key={p.id} value={p.id}>{p.nameEn}</option>)}
          </select>
          <Input name="couponCode" aria-label="Coupon (optional)" placeholder="Coupon (optional)" defaultValue={settings.postPurchase.couponCode ?? ""} />
          <div><SubmitButton>Save</SubmitButton></div>
        </ToastForm>
      </Card>

      <Card className="mb-6 max-w-3xl p-5">
        <h2 className="eyebrow mb-1 text-primary">Exit offer</h2>
        <p className="mb-3 text-sm text-muted-foreground">Once per visit, when a shopper is about to leave checkout (pointer leaving the window on a computer, 45 seconds idle on a phone): your message and a real coupon.</p>
        <ToastForm action={updateConversionSettingsAction} successMessage="Saved" className="grid gap-3 md:grid-cols-2">
          <input type="hidden" name="section" value="exitOffer" />
          <label className="flex items-center gap-2 text-sm md:col-span-2">
            <input type="checkbox" name="enabled" defaultChecked={settings.exitOffer.enabled} /> On
          </label>
          <Input name="couponCode" aria-label="Coupon" placeholder="Coupon code" defaultValue={settings.exitOffer.couponCode ?? ""} />
          <span />
          <Input name="messageEn" aria-label="Message (EN)" placeholder="Message (EN)" defaultValue={settings.exitOffer.messageEn} />
          <Input name="messageAr" aria-label="Message (AR)" placeholder="الرسالة" dir="rtl" defaultValue={settings.exitOffer.messageAr} />
          <div><SubmitButton>Save</SubmitButton></div>
        </ToastForm>
      </Card>

      <Card className="mb-6 max-w-3xl p-5">
        <h2 className="eyebrow mb-1 text-primary">Honest urgency</h2>
        <p className="mb-3 text-sm text-muted-foreground">Nothing invented: no visitor counts, no made-up stock, no names. Low stock is your real stock; a countdown appears only when an automatic offer has a real end date within 72 hours; &quot;recently ordered&quot; shows real completed orders with the product and delivery area only.</p>
        <ToastForm action={updateConversionSettingsAction} successMessage="Saved" className="grid gap-3 md:grid-cols-2">
          <input type="hidden" name="section" value="urgency" />
          <div className="grid gap-1.5">
            <Label htmlFor="lowStockThreshold">Low-stock badge at or below (blank = off)</Label>
            <Input id="lowStockThreshold" name="lowStockThreshold" inputMode="numeric" defaultValue={settings.urgency.lowStockThreshold ?? ""} />
          </div>
          <div className="grid gap-1.5">
            <Label htmlFor="recentOrdersWindowHours">Recently ordered: window (hours)</Label>
            <Input id="recentOrdersWindowHours" name="recentOrdersWindowHours" inputMode="numeric" defaultValue={settings.urgency.recentOrdersWindowHours} />
          </div>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="lowStockShowCount" defaultChecked={settings.urgency.lowStockShowCount} /> Show the count (&quot;Only 3 left&quot;) instead of &quot;Low stock&quot;</label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="countdown" defaultChecked={settings.urgency.countdown} /> Offer countdown</label>
          <label className="flex items-center gap-2 text-sm"><input type="checkbox" name="recentOrders" defaultChecked={settings.urgency.recentOrders} /> Recently ordered popup (3 per visit at most)</label>
          <div><SubmitButton>Save</SubmitButton></div>
        </ToastForm>
      </Card>
    </>
  );
}
