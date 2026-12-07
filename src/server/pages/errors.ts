import { DomainError, type Locale } from "@/shared/errors";

export class InvalidPageError extends DomainError {
  readonly code = "invalid_page";
  constructor(public readonly fields: Record<string, string>) {
    super(`Invalid page: ${Object.keys(fields).join(", ")}`);
    this.name = "InvalidPageError";
  }
  messageFor(locale: Locale): string {
    const detail = Object.entries(this.fields).slice(0, 3).map(([k, v]) => `${k}: ${v}`).join("; ");
    return locale === "ar" ? `بعض قيم الصفحة غير صالحة (${detail})` : `Some page values are invalid (${detail})`;
  }
}

export class PageNotFoundError extends DomainError {
  readonly code = "page_not_found";
  constructor() {
    super("Page not found");
    this.name = "PageNotFoundError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "الصفحة غير موجودة." : "Page not found.";
  }
}

export class NoPageDraftError extends DomainError {
  readonly code = "no_page_draft";
  constructor() {
    super("There is no saved page draft to publish");
    this.name = "NoPageDraftError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "احفظ المسودة أولاً ثم انشرها." : "Save your draft before publishing it.";
  }
}

export class NothingToRevertPageError extends DomainError {
  readonly code = "page_nothing_to_revert";
  constructor() {
    super("There is no earlier version of this page to revert to");
    this.name = "NothingToRevertPageError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "لا توجد نسخة سابقة من هذه الصفحة." : "There is no earlier version of this page to revert to.";
  }
}

export class PageNotPublishedError extends DomainError {
  readonly code = "page_not_published";
  constructor() {
    super("This page is not published");
    this.name = "PageNotPublishedError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "هذه الصفحة غير منشورة." : "This page is not published.";
  }
}

export class InvalidPageSlugError extends DomainError {
  readonly code = "invalid_page_slug";
  constructor(public readonly slug: string) {
    super(`Invalid page address: ${slug}`);
    this.name = "InvalidPageSlugError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "عنوان الصفحة غير صالح: استخدم حروفاً إنجليزية صغيرة وأرقاماً وشرطات، ولا تستخدم اسماً محجوزاً."
      : "That page address is not allowed: use lower-case letters, numbers and dashes, and not a reserved name.";
  }
}

export class PageSlugTakenError extends DomainError {
  readonly code = "page_slug_taken";
  constructor(public readonly slug: string) {
    super(`A page already uses ${slug}`);
    this.name = "PageSlugTakenError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "هناك صفحة أخرى تستخدم هذا العنوان." : "Another page already uses that address.";
  }
}

export class NotACustomPageError extends DomainError {
  readonly code = "not_a_custom_page";
  constructor() {
    super("Only custom pages can be deleted");
    this.name = "NotACustomPageError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "يمكن حذف الصفحات المخصصة فقط." : "Only custom pages can be deleted.";
  }
}

export class CustomPageLimitError extends DomainError {
  readonly code = "custom_page_limit";
  constructor(public readonly limit: number) {
    super(`At most ${limit} custom pages`);
    this.name = "CustomPageLimitError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? `الحد الأقصى ${this.limit} صفحة مخصصة.` : `You can have at most ${this.limit} custom pages.`;
  }
}
