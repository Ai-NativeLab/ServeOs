export * from "./settings";
export * from "./errors";
export { setRelatedProducts, listRelatedProducts, oftenBoughtTogether, crossSellMap, cartSuggestions, MAX_RELATED } from "./cross-sell";
export { postPurchaseOfferFor, acceptPostPurchaseOffer, linkedOrderOf, orderLinksFor, POST_PURCHASE_WINDOW_MS, type PostPurchaseOffer, type OrderLinksView } from "./post-purchase";
export type { ProductRelated, ConversionEvent, OrderLink } from "./schema";
export { lowStockBadges, recentOrderNotices, RECENT_NOTICES_MAX, type RecentOrderNotice } from "./urgency";
export { conversionUptake, type ConversionUptake } from "./report";
export { exitOfferForCheckout, revealExitOffer, type ExitOfferView, type ExitOfferReveal } from "./exit-offer";
