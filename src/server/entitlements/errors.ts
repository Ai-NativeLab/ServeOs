import { DomainError, type Locale } from "@/shared/errors";

export class QuotaExceededError extends DomainError {
  readonly code = "quota_exceeded";
  constructor(public resource: string, public limit: number, public current: number) {
    super(`Quota exceeded for ${resource} (${current}/${limit})`);
    this.name = "QuotaExceededError";
  }
  messageFor(locale: Locale): string {
    // The monthly order cap is not something the merchant "has too many of":
    // it is why adding to the store is paused, and the message has to say so —
    // "you've reached your orders limit" on a New product form explains nothing.
    if (this.resource === "orders") {
      return locale === "ar"
        ? "استهلكت حصة الطلبات الشهرية في باقتك بما فيها الزيادة المسموحة، لذلك لا يمكن إضافة منتجات أو فروع حتى الشهر القادم. رقِّ باقتك من الإعدادات ← الفوترة."
        : "You've used this month's order allowance on your plan, including the extra on top, so products and branches can't be added until next month. Upgrade in Settings → Billing.";
    }
    return locale === "ar"
      ? `لقد وصلت إلى الحد الأقصى لـ ${this.resource}. يرجى ترقية باقتك.`
      : `You've reached your ${this.resource} limit. Please upgrade your plan.`;
  }
}

export class FeatureNotAvailableError extends DomainError {
  readonly code = "feature_unavailable";
  constructor(public feature: string) {
    super(`Feature not available: ${feature}`);
    this.name = "FeatureNotAvailableError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `هذه الميزة (${this.feature}) غير متاحة في باقتك الحالية.`
      : `The ${this.feature} feature isn't available on your current plan.`;
  }
}
