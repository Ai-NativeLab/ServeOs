export const VERTICAL_IDS = ["restaurant", "retail", "pharmacy", "timber", "online_store"] as const;
export type VerticalId = (typeof VERTICAL_IDS)[number];

export type VerticalCapabilities = {
  modifiers: boolean;
  variants: boolean;
  /** @deprecated Legacy alias of `inventory`, kept equal to it for the migration
   * window and dropped once the flat integer counter is gone (spec Migration §5). */
  stockTracking: boolean;
  serviceCharge: boolean;
  /** Spec 8: the per-branch, unit-aware stock ledger. Gates the whole deduction path in placeOrder. */
  inventory: boolean;
  /** Spec 8: recipes/BOM linking a sold item to its inventory ingredients. Restaurant-only. */
  recipes: boolean;
  /** P4 (timber): products priced per unit of measure instead of per each. */
  dimensionalProducts: boolean;
  /** P4: the UoM picker/label surfaces in dashboard product forms. */
  unitsOfMeasure: boolean;
  /** P4: a customer can be trade-approved for a per-order discount %. */
  tradeAccounts: boolean;
  /** P3 (pharmacy): customers upload a prescription for Rx-flagged products. */
  prescriptionUpload: boolean;
  /** P3: an Rx order is gated on pharmacist review before fulfilment. */
  pharmacistReview: boolean;
  /** P3 fast-follow: per-line tax classes (VAT-exempt medicines). */
  taxClasses: boolean;
  /** S1: orders can ship to an address through a tenant's shipping zones.
   *  Offered at checkout only once the tenant has an active zone. */
  shipping: boolean;
  /** S1 (declared; S4 gives it behaviour): single-product landing pages. */
  landingPages: boolean;
  /** S1 (declared; G6 gives it behaviour): refused-order protection. */
  orderProtection: boolean;
  /** S1: the business has physical premises — branches, opening hours, pickup
   *  and branch delivery areas. Off means one implicit, always-open branch is
   *  created at registration and the branch screens are hidden. */
  premises: boolean;
};

export type LocalizedLabel = { en: string; ar: string };

export type VerticalTerms = {
  businessNoun: LocalizedLabel;      // "restaurant" / "store" / "pharmacy" / "yard" / "store"
  catalogNoun: LocalizedLabel;       // dashboard nav: "Menu" / "Products" / "Products" / "Yard"
  storefrontHeading: LocalizedLabel; // storefront section: "Menu" / "Shop" / "Shop" / "Yard"
  businessTypeLabel: LocalizedLabel; // "Cuisine" / "Store type" / "Store type" / "Yard type"
  notFoundTitle: LocalizedLabel;     // storefront: unknown slug
  gettingReadyBody: LocalizedLabel;  // storefront: tenant not servable
  emptyCatalogTitle: LocalizedLabel; // "Menu coming soon" / "Catalog coming soon" / ...
  emptyCatalogBody: LocalizedLabel;
  statusPreparing: LocalizedLabel;   // "Preparing" / "Being packed"
  statusReady: LocalizedLabel;       // "Ready" / "Ready for collection"
};

export type AdjustmentKind = "vat" | "service_charge";

export type VerticalDescriptor = {
  key: VerticalId;
  accent: string; // hex, shared with the marketing landing tokens
  capabilities: VerticalCapabilities;
  terminology: VerticalTerms;
  storefront: { template: "menu" | "shop" | "store"; showWhatsapp: boolean };
  checkout: { adjustments: AdjustmentKind[] };
};

/** Compat shape consumed by the merged StorefrontShell (derived, never hand-written). */
export type VerticalStorefrontCopy = {
  menuHeading: string;
  showWhatsapp: boolean;
  emptyMenuTitle: string;
  emptyMenuDesc: string;
};
