import { DomainError, type Locale } from "@/shared/errors";

/** The vertical does not ship, or (at checkout) the chosen zone is unknown or inactive. */
export class ShippingNotAvailableError extends DomainError {
  readonly code = "shipping_not_available";
  constructor() {
    super("Shipping is not available");
    this.name = "ShippingNotAvailableError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "الشحن غير متاح لهذا العنوان حالياً" : "Shipping isn't available for this address right now";
  }
}

/** A zone failed validation; `detail` names the rule, for the dashboard toast. */
export class InvalidShippingZoneError extends DomainError {
  readonly code = "invalid_shipping_zone";
  constructor(public readonly detail: string) {
    super(`Invalid shipping zone: ${detail}`);
    this.name = "InvalidShippingZoneError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? `منطقة شحن غير صالحة: ${this.detail}` : `Invalid shipping zone: ${this.detail}`;
  }
}

/** An area already belongs to another active zone — an address must resolve to one fee. */
export class ShippingAreaOverlapError extends DomainError {
  readonly code = "shipping_area_overlap";
  constructor(public readonly area: string) {
    super(`Area already covered by another zone: ${area}`);
    this.name = "ShippingAreaOverlapError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `المنطقة "${this.area}" مضافة بالفعل إلى منطقة شحن أخرى`
      : `"${this.area}" is already covered by another shipping zone`;
  }
}

export class ShippingZoneNotFoundError extends DomainError {
  readonly code = "shipping_zone_not_found";
  constructor() {
    super("Shipping zone not found");
    this.name = "ShippingZoneNotFoundError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "منطقة الشحن غير موجودة" : "Shipping zone not found";
  }
}
