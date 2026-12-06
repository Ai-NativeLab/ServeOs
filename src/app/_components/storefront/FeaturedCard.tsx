"use client";
import { useI18n } from "@/lib/i18n/client";
import { productText } from "./bilingual";
import type { MenuProduct } from "./ProductCard";

export function FeaturedCard({ product, currency, interactive, onOpen }: {
  product: MenuProduct; currency: string; interactive: boolean; onOpen: () => void;
}) {
  const { t, money, locale } = useI18n();
  const text = productText(locale, product);
  const inStock = product.inStock;

  return (
    <button
      type="button"
      onClick={interactive && inStock ? onOpen : undefined}
      disabled={!interactive || !inStock}
      aria-label={!inStock ? t("product.outOfStockAria", { name: text.name }) : interactive ? t("product.configureAria", { name: text.name }) : text.name}
      className="card-lift relative block h-44 w-full overflow-hidden rounded-2xl text-start disabled:opacity-100 sm:h-52"
    >
      {product.imageUrl
        ? /* eslint-disable-next-line @next/next/no-img-element */
          <img src={product.imageUrl} alt="" width={800} height={416} loading="lazy" className={`h-full w-full object-cover ${!inStock ? "opacity-40 grayscale" : ""}`} />
        : <div className="h-full w-full bg-secondary" />}
      <div className={`absolute inset-0 bg-gradient-to-r rtl:bg-gradient-to-l ${inStock ? "from-ink/85 via-ink/40 to-transparent" : "from-ink/95 via-ink/70 to-ink/40"}`} />
      <div className="absolute inset-y-0 start-0 flex max-w-[75%] flex-col justify-end p-4 sm:p-5">
        {!inStock ? (
          <span className="sf-badge-soft mb-2 self-start">{t("common.outOfStock")}</span>
        ) : (
          <span className="sf-badge-soft mb-2 self-start">{t("badge.featured")}</span>
        )}
        <h3 className="line-clamp-2 font-display text-xl font-bold text-white sm:text-2xl">{text.name}</h3>
        {text.secondaryName && <span dir="rtl" className="text-sm text-white/85">{text.secondaryName}</span>}
        {text.description && <p className="mt-1 line-clamp-2 text-xs text-white/85 sm:text-sm">{text.description}</p>}
        {text.secondaryDescription && (
          <p dir="rtl" className="mt-0.5 line-clamp-2 text-xs text-white/85 sm:text-sm">
            {text.secondaryDescription}
          </p>
        )}
        <span className="mt-2 font-display text-lg font-bold text-white">{money(product.effectivePrice, currency)}</span>
      </div>
    </button>
  );
}
