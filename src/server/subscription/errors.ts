import { DomainError, type Locale } from "@/shared/errors";

/** A plan has no price in the tenant's currency. Raised instead of falling back
 *  to the plan's base (EGP) price: an invoice in the wrong currency is worse
 *  than no invoice, because someone may pay it. */
export class PlanPriceUnavailableError extends DomainError {
  readonly code = "plan_price_unavailable";
  constructor(public readonly planId: string, public readonly currency: string) {
    super(`Plan ${planId} has no ${currency} price`);
    this.name = "PlanPriceUnavailableError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `هذه الباقة غير مسعّرة بعد بعملة ${this.currency}. تواصل معنا لإتمام الاشتراك.`
      : `This plan isn't priced in ${this.currency} yet. Contact us to subscribe.`;
  }
}
