import type { BundleComponentInput } from "@/server/catalog/bundles";
import type { ConversionSettingsPatch } from "@/server/conversion/settings";

/**
 * The conversion page's forms → service input (conversion spec §7). Shape
 * only: every rule is the service's, so a hand-crafted POST meets the same
 * checks.
 */
const str = (f: FormData, k: string) => {
  const v = f.get(k);
  return typeof v === "string" ? v.trim() : "";
};

export const BUNDLE_ROWS = 6;

export function parseBundleForm(f: FormData): { bundleProductId: string; components: BundleComponentInput[] } {
  const components: BundleComponentInput[] = [];
  for (let i = 0; i < BUNDLE_ROWS; i++) {
    const [productId, variantId = ""] = str(f, `component_${i}`).split(":");
    if (!productId) continue;
    components.push({ productId, variantId: variantId || null, quantity: Number(str(f, `quantity_${i}`) || "1") });
  }
  return { bundleProductId: str(f, "bundleProductId"), components };
}

export function parseRelatedForm(f: FormData): { productId: string; relatedIds: string[] } {
  return {
    productId: str(f, "productId"),
    relatedIds: f.getAll("relatedIds").filter((v): v is string => typeof v === "string" && v !== ""),
  };
}

export function parseSettingsForm(f: FormData): ConversionSettingsPatch {
  const on = (k: string) => str(f, k) !== "";
  const section = str(f, "section");
  if (section === "crossSell") return { crossSell: { oftenBoughtTogether: on("oftenBoughtTogether") } };
  if (section === "postPurchase") {
    return { postPurchase: { enabled: on("enabled"), productId: str(f, "productId") || null, couponCode: str(f, "couponCode") || null } };
  }
  if (section === "exitOffer") {
    return { exitOffer: { enabled: on("enabled"), couponCode: str(f, "couponCode") || null, messageEn: str(f, "messageEn"), messageAr: str(f, "messageAr") } };
  }
  return {
    urgency: {
      lowStockThreshold: str(f, "lowStockThreshold") === "" ? null : Number(str(f, "lowStockThreshold")),
      lowStockShowCount: on("lowStockShowCount"),
      countdown: on("countdown"),
      recentOrders: on("recentOrders"),
      recentOrdersWindowHours: Number(str(f, "recentOrdersWindowHours") || "48"),
    },
  };
}
