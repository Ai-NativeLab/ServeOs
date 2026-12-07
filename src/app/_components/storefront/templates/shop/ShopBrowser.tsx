"use client";
import { useEffect, useState } from "react";
import { RecentOrdersPopup } from "../../RecentOrdersPopup";
import { suggestedProducts } from "../../CrossSellStrip";
import { cartSuggestions } from "@/lib/cross-sell";
import { NO_CONVERSION, type StorefrontConversion } from "../../conversion";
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
  type CartLine,
} from "@/app/_components/cart";
import { computeDimensionalUnitPrice } from "@/server/catalog/dimensional-pricing";
import { isDimensionalUom } from "@/server/catalog/uom-values";
import { type MenuProduct } from "@/app/_components/storefront/ProductCard";
import { CartBar } from "@/app/_components/storefront/CartBar";
import { BranchPickSheet } from "@/app/_components/storefront/BranchPickSheet";
import { CartDrawer } from "@/app/_components/storefront/CartDrawer";
import { SectionHeader } from "@/app/_components/storefront/SectionHeader";
import { ShopProductCard } from "./ShopProductCard";
import { CartAnnouncer, quantityAnnouncement } from "@/app/_components/storefront/QuickAddControl";
import { RetailProductSheet } from "./RetailProductSheet";
import { filterCatalog } from "./shop-search";
import { useI18n } from "@/lib/i18n/client";
import { categoryHeading } from "@/app/_components/storefront/bilingual";

export function ShopBrowser({
  menu, branchId, slug, orderingEnabled, branches, currency, preorderOnly, freeDeliveryThreshold = null, conversion = NO_CONVERSION,
}: {
  menu: PublishedMenu;
  branchId: string | null;
  slug: string;
  orderingEnabled: boolean;
  preorderOnly: boolean;
  branches: { id: string; name: string; open: boolean }[];
  currency: string;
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
  const [query, setQuery] = useState("");
  const needsBranchPick = branchId === null && branches.length > 1;

  useEffect(() => {
    const onChange = () => setCart(loadCart());
    onChange();
    window.addEventListener("serveos-cart-changed", onChange);
    return () => window.removeEventListener("serveos-cart-changed", onChange);
  }, []);

  function add(p: MenuProduct, variantId: string | null, quantity: number, dimensions?: CartLine["dimensions"]) {
    const v = variantId ? p.variants.find((x) => x.id === variantId) : null;
    // P4: a dimensional product's effectivePrice is per-unit-of-measure, not
    // a fixed each-price — the sheet already validated dimensions are present.
    const unitPrice = p.unitOfMeasure && isDimensionalUom(p.unitOfMeasure) && dimensions
      ? computeDimensionalUnitPrice(p.effectivePrice, p.unitOfMeasure, dimensions)
      : v ? v.price : p.effectivePrice;
    setCart(addLine(branchId, {
      productId: p.id,
      variantId: v?.id,
      variantNameEn: v?.nameEn,
      variantNameAr: v?.nameAr,
      nameEn: p.nameEn, nameAr: p.nameAr, quantity,
      unitPrice,
      selectedOptionIds: [],
      modifierSummaryEn: v?.nameEn ?? "", // CartDrawer renders this as the line summary
      modifierSummaryAr: v ? v.nameAr?.trim() || v.nameEn : "",
      dimensions,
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
  const visible = filterCatalog(menu.categories, query);

  return (
    <>
      <div className="sticky top-0 z-20 -mx-4 bg-background/90 px-4 py-3 backdrop-blur sm:-mx-6 sm:px-6">
        <input
          type="search"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder={t("shop.searchPlaceholder")}
          aria-label={t("shop.searchAria")}
          className="w-full rounded-full border border-border bg-card px-4 py-2.5 text-base text-ink outline-none transition-colors focus:border-primary-ink/60 sm:text-sm"
        />
      </div>

      {visible.length === 0 && (
        <p className="py-12 text-center text-sm text-muted-foreground">{t("shop.noMatch", { query })}</p>
      )}

      {visible.map((cat) => (
        <div key={cat.id} id={`category-${cat.id}`} className="scroll-mt-32 py-6">
          <SectionHeader {...categoryHeading(locale, cat)} count={cat.products.length} />
          <div className="mt-4 grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
            {cat.products.map((p) => {
              const simpleQty = getSimpleProductQuantity(cart, p.id, branchId);
              return (
                <ShopProductCard
                  key={p.id}
                  product={p}
                  interactive={orderingEnabled}
                  onOpen={() => (needsBranchPick ? setBranchPickFor(p.id) : setActiveProduct(p))}
                  currency={currency}
                  quantity={simpleQty}
                  onQuickAdd={() => changeSimpleQuantity(p, 1)}
                  onIncrement={() => changeSimpleQuantity(p, 1)}
                  onDecrement={() => changeSimpleQuantity(p, -1)}
                />
              );
            })}
          </div>
        </div>
      ))}

      {orderingEnabled && (
        <>
          <RetailProductSheet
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
