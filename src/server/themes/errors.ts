import { DomainError, type Locale } from "@/shared/errors";

export class InvalidThemeError extends DomainError {
  readonly code = "invalid_theme";
  constructor(public readonly fields: string[]) {
    super(`Invalid theme: ${fields.join(", ")}`);
    this.name = "InvalidThemeError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `قيم غير صالحة في المظهر: ${this.fields.join("، ")}`
      : `Some theme values are invalid: ${this.fields.join(", ")}`;
  }
}

export class NoThemeDraftError extends DomainError {
  readonly code = "no_theme_draft";
  constructor() {
    super("There is no saved theme draft to publish");
    this.name = "NoThemeDraftError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "احفظ المسودة أولاً ثم انشرها." : "Save your draft before publishing it.";
  }
}

export class NothingToRevertError extends DomainError {
  readonly code = "nothing_to_revert";
  constructor() {
    super("There is no earlier theme to revert to");
    this.name = "NothingToRevertError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "لا يوجد مظهر سابق للرجوع إليه." : "There is no earlier theme to revert to.";
  }
}

export class AlreadyOriginalLookError extends DomainError {
  readonly code = "already_original_look";
  constructor() {
    super("The storefront already shows its original look");
    this.name = "AlreadyOriginalLookError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "متجرك يعرض مظهره الأصلي بالفعل." : "Your storefront already shows its original look.";
  }
}
