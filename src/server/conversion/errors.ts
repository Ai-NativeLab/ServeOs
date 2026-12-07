import { DomainError, type Locale } from "@/shared/errors";

export class ConversionSettingsError extends DomainError {
  readonly code = "conversion_settings_invalid";
  constructor(readonly detail: string) {
    super(`Invalid conversion settings: ${detail}`);
    this.name = "ConversionSettingsError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "لا يمكن حفظ هذه الإعدادات" : `These settings cannot be saved: ${this.detail}`;
  }
}

export class CrossSellError extends DomainError {
  readonly code = "cross_sell_invalid";
  constructor(readonly detail: string) {
    super(`Invalid related products: ${detail}`);
    this.name = "CrossSellError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "لا يمكن حفظ المنتجات المقترحة" : `Related products cannot be saved: ${this.detail}`;
  }
}

/** The post-purchase offer cannot be taken (anymore) for this order. */
export class OfferUnavailableError extends DomainError {
  readonly code = "offer_unavailable";
  constructor(readonly detail: string) {
    super(`Offer unavailable: ${detail}`);
    this.name = "OfferUnavailableError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "هذا العرض لم يعد متاحًا" : "This offer is no longer available";
  }
}
