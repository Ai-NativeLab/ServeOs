"use client";
import { useI18n } from "@/lib/i18n/client";
import type { MenuProduct } from "./ProductCard";

/** What a bundle contains (conversion spec §3), on the product sheet. */
export function BundleContents({ bundle }: { bundle: MenuProduct["bundle"] }) {
  const { t, text: pick } = useI18n();
  if (!bundle || bundle.components.length === 0) return null;
  return (
    <div className="mt-5" data-testid="bundle-contents">
      <span className="eyebrow text-ink">{t("product.bundleIncludes")}</span>
      <ul className="mt-2 flex flex-col gap-1 text-sm text-ink">
        {bundle.components.map((c) => (
          <li key={`${c.productId}-${c.variantId ?? ""}`}>
            {c.quantity > 1 ? `${c.quantity} × ` : ""}{pick(c.nameEn, c.nameAr)}
          </li>
        ))}
      </ul>
    </div>
  );
}
