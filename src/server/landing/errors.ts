import { DomainError, type Locale } from "@/shared/errors";

export class LandingNotFoundError extends DomainError {
  readonly code = "landing_not_found";
  constructor() {
    super("Landing page not found");
    this.name = "LandingNotFoundError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "صفحة الهبوط غير موجودة." : "Landing page not found.";
  }
}

export class InvalidLandingError extends DomainError {
  readonly code = "invalid_landing";
  constructor(public readonly fields: Record<string, string>) {
    super(`Invalid landing page: ${Object.keys(fields).join(", ")}`);
    this.name = "InvalidLandingError";
  }
  messageFor(locale: Locale): string {
    const detail = Object.entries(this.fields).slice(0, 3).map(([k, v]) => `${k}: ${v}`).join("; ");
    return locale === "ar" ? `بعض قيم الصفحة غير صالحة (${detail})` : `Some page values are invalid (${detail})`;
  }
}

export class LandingSlugTakenError extends DomainError {
  readonly code = "landing_slug_taken";
  constructor(public readonly slug: string) {
    super(`A landing page already uses ${slug}`);
    this.name = "LandingSlugTakenError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "هناك صفحة هبوط أخرى تستخدم هذا العنوان." : "Another landing page already uses that address.";
  }
}

export class LandingPagesUnavailableError extends DomainError {
  readonly code = "landing_pages_unavailable";
  constructor() {
    super("Landing pages are not available for this store type");
    this.name = "LandingPagesUnavailableError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "صفحات الهبوط غير متاحة لهذا النوع من المتاجر." : "Landing pages are not available for this type of store.";
  }
}

export class LandingPrescriptionProductError extends DomainError {
  readonly code = "landing_prescription_product";
  constructor() {
    super("Prescription-only products cannot have a landing page");
    this.name = "LandingPrescriptionProductError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "لا يمكن إنشاء صفحة هبوط لدواء يُصرف بوصفة طبية."
      : "Prescription-only medicines cannot have a landing page.";
  }
}

export class LandingNeedsProductError extends DomainError {
  readonly code = "landing_needs_product";
  constructor() {
    super("This landing page's product was deleted");
    this.name = "LandingNeedsProductError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "حُذف المنتج الذي تبيعه هذه الصفحة، فلا يمكن نشرها."
      : "The product this page sold was deleted, so it cannot be published.";
  }
}
