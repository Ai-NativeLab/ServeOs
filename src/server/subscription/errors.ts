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

/** The plan's price in the tenant's currency has not been confirmed yet, so the
 *  tenant cannot raise an invoice for itself; it asks for the plan instead. */
export class PlanPriceProvisionalError extends DomainError {
  readonly code = "plan_price_provisional";
  constructor(public readonly planId: string, public readonly currency: string) {
    super(`Plan ${planId} has only a provisional ${currency} price`);
    this.name = "PlanPriceProvisionalError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `أسعار ${this.currency} لم تُعتمد بعد. اطلب الباقة وسنتواصل معك.`
      : `Pricing in ${this.currency} is being finalised. Request this plan and we'll be in touch.`;
  }
}

/** A paid-for downgrade is already waiting for the current period to end. */
export class PlanChangeScheduledError extends DomainError {
  readonly code = "plan_change_scheduled";
  constructor(public readonly effectiveAt: Date) {
    super(`A plan change is already scheduled for ${effectiveAt.toISOString()}`);
    this.name = "PlanChangeScheduledError";
  }
  messageFor(locale: Locale): string {
    const date = this.effectiveAt.toISOString().slice(0, 10);
    return locale === "ar"
      ? `لديك تغيير باقة مجدول بتاريخ ${date}. يمكنك الترقية فقط قبل هذا التاريخ.`
      : `A plan change is already scheduled for ${date}. Until then you can only upgrade.`;
  }
}
