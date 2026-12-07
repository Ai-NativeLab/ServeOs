import { DomainError, type Locale } from "@/shared/errors";
import type { CheckoutFieldRefusal } from "@/lib/checkout-fields";

/**
 * A checkout submission the store's field registry refuses (G4, #226). The
 * message names the field by the label the shopper saw, in their language.
 */
export class CheckoutFieldError extends DomainError {
  readonly code: "checkout_field_required" | "checkout_field_invalid";
  constructor(
    public readonly key: string,
    public readonly reason: CheckoutFieldRefusal["reason"],
    private readonly labels: { en: string; ar: string },
  ) {
    super(`Checkout field ${key}: ${reason}`);
    this.name = "CheckoutFieldError";
    this.code = reason === "required" ? "checkout_field_required" : "checkout_field_invalid";
  }
  messageFor(locale: Locale): string {
    const label = locale === "ar" ? this.labels.ar : this.labels.en;
    if (this.reason === "required") return locale === "ar" ? `يرجى إدخال: ${label}` : `Please fill in: ${label}`;
    if (this.reason === "too_long") return locale === "ar" ? `${label}: النص أطول من المسموح` : `${label} is too long`;
    return locale === "ar" ? `يرجى التحقق من: ${label}` : `Please check: ${label}`;
  }
}
