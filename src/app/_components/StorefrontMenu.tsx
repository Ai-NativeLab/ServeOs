"use client";
import { useEffect, useState } from "react";
import { RecentOrdersPopup } from "./storefront/RecentOrdersPopup";
import { suggestedProducts } from "./storefront/CrossSellStrip";
import { cartSuggestions } from "@/lib/cross-sell";
import { NO_CONVERSION, type StorefrontConversion } from "./storefront/conversion";
import type { PublishedMenu } from "@/server/catalog/schema";
import {
  addLine,
  loadCart,
  setLineQuantity,
  clearCart,
  cartSubtotal,
  getSimpleProductQuantity,
  updateSimpleProductQuantity,
  type Cart,
} from "./cart";
import { CategoryNav } from "./storefront/CategoryNav";
import { ProductCard, type MenuProduct } from "./storefront/ProductCard";
import { CartAnnouncer, quantityAnnouncement } from "./storefront/QuickAddControl";
import { ProductSheet } from "./storefront/ProductSheet";
import { CartBar } from "./storefront/CartBar";
import { BranchPickSheet } from "./storefront/BranchPickSheet";
import { CartDrawer } from "./storefront/CartDrawer";
import { SectionHeader } from "./storefront/SectionHeader";
import { categoryHeading } from "./storefront/bilingual";
import { FeaturedCard } from "./storefront/FeaturedCard";
import { isNewProduct } from "@/lib/product-badges";
import { useI18n } from "@/lib/i18n/client";

export function StorefrontMenu({
  menu, branchId, slug, orderingEnabled, branches, currency, preorderOnly, popularIds, freeDeliveryThreshold = null, conversion = NO_CONVERSION,
}: {
  menu: PublishedMenu;
  branchId: string | null;
  slug: string;
  orderingEnabled: boolean;
  preorderOnly: boolean;
  branches: { id: string; name: string; open: boolean }[];
  currency: string;
  popularIds: string[];
  freeDeliveryThreshold?: number | null;
  /** Conversion tools (quantity tiers, …); empty for a store not using them. */
  conversion?: StorefrontConversion;
}) {
  const { t, text, locale } = useI18n();
  const [cart, setCart] = useState<Cart>({ branchId: null, lines: [] });
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [activeProduct, setActiveProduct] = useState<MenuProduct | null>(null);
  const [branchPickFor, setBranchPickFor] = useState<string | null>(null);
  const [announcement, setAnnouncement] = useState("");
  const needsBranchPick = branchId === null && branches.length > 1;

  useEffect(() => {
    const onChange = () => setCart(loadCart());
    onChange();
    window.addEventListener("serveos-cart-changed", onChange);
    return () => window.removeEventListener("serveos-cart-changed", onChange);
  }, []);

  useEffect(() => {
    const wanted = new URLSearchParams(window.location.search).get("product");
    if (!wanted) return;
    const product = menu.categories.flatMap((c) => c.products).find((p) => p.id === wanted);
    // eslint-disable-next-line react-hooks/set-state-in-effect -- opening a deep-linked product (?product=) from the URL on mount
    if (product) setActiveProduct(product);
    const params = new URLSearchParams(window.location.search);
    params.delete("product");
    const qs = params.toString();
    window.history.replaceState(null, "", qs ? `?${qs}` : window.location.pathname);
  }, [menu]);

  function add(p: MenuProduct, optionIds: string[], quantity: number) {
    const deltas = p.modifierGroups.flatMap((g) => g.options).filter((o) => optionIds.includes(o.id)).reduce((s, o) => s + Number(o.priceDelta), 0);
    const chosen = p.modifierGroups.flatMap((g) => g.options).filter((o) => optionIds.includes(o.id));
    const summary = chosen.map((o) => o.nameEn).join(", ");
    // Arabic twin, option by option, so one untranslated option falls back
    // alone instead of dragging the whole summary to English.
    const summaryAr = chosen.map((o) => o.nameAr?.trim() || o.nameEn).join("، ");
    setCart(addLine(branchId, {
      productId: p.id, nameEn: p.nameEn, nameAr: p.nameAr, quantity,
      unitPrice: p.effectivePrice + deltas, selectedOptionIds: optionIds, modifierSummaryEn: summary, modifierSummaryAr: summaryAr,
      requiresPrescription: p.requiresPrescription,
    }));
  }

  /** Card quick-add / stepper. Increments need a branch first (same as the
   * sheet); decrements only ever touch lines already in this branch's cart. */
  function changeSimpleQuantity(p: MenuProduct, delta: 1 | -1) {
    if (delta > 0 && needsBranchPick) {
      setBranchPickFor(p.id);
      return;
    }
    const next = updateSimpleProductQuantity(
      branchId,
      { id: p.id, nameEn: p.nameEn, nameAr: p.nameAr, effectivePrice: p.effectivePrice },
      delta,
    );
    setCart(next);
    setAnnouncement(quantityAnnouncement(text(p.nameEn, p.nameAr), getSimpleProductQuantity(next, p.id, branchId), t));
  }

  // Cross-sell (conversion spec §4): one tap adds a product with no choices;
  // anything else opens its sheet.
  const allProducts = menu.categories.flatMap((c) => c.products);
  function addSuggested(p: MenuProduct) {
    if (needsBranchPick) {
      setBranchPickFor(p.id);
      return;
    }
    const next = addLine(branchId, {
      productId: p.id, nameEn: p.nameEn, nameAr: p.nameAr, quantity: 1, unitPrice: p.effectivePrice,
      selectedOptionIds: [], modifierSummaryEn: "", requiresPrescription: p.requiresPrescription, origin: "cross_sell",
    });
    setCart(next);
    setAnnouncement(quantityAnnouncement(text(p.nameEn, p.nameAr), getSimpleProductQuantity(next, p.id, branchId), t));
  }
  function openSuggested(p: MenuProduct) {
    setDrawerOpen(false);
    setActiveProduct(p);
  }

  const itemCount = cart.lines.reduce((s, l) => s + l.quantity, 0);

  return (
    <>
      <CategoryNav categories={menu.categories.map((c) => ({ id: c.id, nameEn: c.nameEn, nameAr: c.nameAr }))} />

      {menu.categories.map((cat) => {
        const featured = cat.products.find((p) => p.isFeatured) ?? null;
        const rest = cat.products.filter((p) => p.id !== featured?.id);
        return (
          <div key={cat.id} id={`category-${cat.id}`} className="scroll-mt-32 py-6">
            <SectionHeader {...categoryHeading(locale, cat)} count={cat.products.length} />
            {featured && (
              <div className="mt-4">
                <FeaturedCard
                  product={featured}
                  currency={currency}
                  interactive={orderingEnabled}
                  onOpen={() => (needsBranchPick ? setBranchPickFor(featured.id) : setActiveProduct(featured))}
                />
              </div>
            )}
            <div className="mt-4 grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
              {rest.map((p) => {
                const simpleQty = getSimpleProductQuantity(cart, p.id, branchId);
                return (
                  <ProductCard
                    key={p.id}
                    product={p}
                    interactive={orderingEnabled}
                    onOpen={() => (needsBranchPick ? setBranchPickFor(p.id) : setActiveProduct(p))}
                    currency={currency}
                    badge={popularIds.includes(p.id) ? "popular" : isNewProduct(p.createdAt) ? "new" : null}
                    quantity={simpleQty}
                    onQuickAdd={() => changeSimpleQuantity(p, 1)}
                    onIncrement={() => changeSimpleQuantity(p, 1)}
                    onDecrement={() => changeSimpleQuantity(p, -1)}
                  />
                );
              })}
            </div>
          </div>
        );
      })}

      {orderingEnabled && (
        <>
          <ProductSheet
            product={activeProduct}
            open={activeProduct !== null}
            onOpenChange={(open) => !open && setActiveProduct(null)}
            onAdd={add}
            currency={currency}
            tiers={activeProduct ? conversion.quantityTiers[activeProduct.id] : undefined}
            suggestions={activeProduct ? suggestedProducts(allProducts, conversion.crossSell[activeProduct.id] ?? [], [activeProduct.id]) : []}
            onAddSuggestion={addSuggested}
            onOpenSuggestion={setActiveProduct}
            lowStock={activeProduct ? conversion.lowStock[activeProduct.id] : undefined}
            offerEndsAt={activeProduct ? conversion.offerEnds[activeProduct.id] : undefined}
          />
          <BranchPickSheet
            branches={branches}
            open={branchPickFor !== null}
            onOpenChange={(o) => !o && setBranchPickFor(null)}
            productId={branchPickFor}
          />
          <CartBar count={itemCount} subtotal={cartSubtotal(cart.lines)} onOpen={() => setDrawerOpen(true)} currency={currency} />
          <CartDrawer
            cart={cart}
            slug={slug}
            currency={currency}
            freeDeliveryThreshold={freeDeliveryThreshold}
            preorderOnly={preorderOnly}
            open={drawerOpen}
            onOpenChange={setDrawerOpen}
            onSetQuantity={(i, q) => setCart(setLineQuantity(i, q))}
            suggestions={suggestedProducts(allProducts, cartSuggestions(conversion.crossSell, cart.lines.map((l) => l.productId)))}
            onAddSuggestion={addSuggested}
            onOpenSuggestion={openSuggested}
            onClear={() => {
              clearCart();
              setCart({ branchId: null, lines: [] });
            }}
          />
          <CartAnnouncer message={announcement} />
          {conversion.recentOrders && <RecentOrdersPopup slug={slug} />}
        </>
      )}
    </>
  );
}
