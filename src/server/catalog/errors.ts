import { DomainError, type Locale } from "@/shared/errors";

export class CategoryNotEmptyError extends DomainError {
  readonly code = "category_not_empty";
  constructor() {
    super("Category still has products");
    this.name = "CategoryNotEmptyError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "أزل جميع المنتجات أولاً" : "Remove all products first";
  }
}

export class ProductNotFoundError extends DomainError {
  readonly code = "product_not_found";
  constructor() {
    super("Product not found");
    this.name = "ProductNotFoundError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "المنتج غير موجود" : "Product not found";
  }
}

export class InvalidModifierRulesError extends DomainError {
  readonly code = "invalid_modifier_rules";
  constructor() {
    super("Invalid modifier selection rules");
    this.name = "InvalidModifierRulesError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "قواعد الاختيار غير صالحة" : "Invalid selection rules";
  }
}

export class InvalidVariantError extends DomainError {
  readonly code = "invalid_variant";
  constructor() {
    super("Invalid product variant");
    this.name = "InvalidVariantError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "خيار المنتج غير متاح" : "That product option is unavailable";
  }
}

export class ProductArchivedError extends DomainError {
  readonly code = "product_archived";
  constructor() {
    super("Product is archived");
    this.name = "ProductArchivedError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "المنتج مؤرشف — استعده أولاً" : "This product is archived — restore it first";
  }
}

export class ProductHasHistoryError extends DomainError {
  readonly code = "product_has_history";
  constructor() {
    super("Product has sales history");
    this.name = "ProductHasHistoryError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "تم بيع هذا المنتج من قبل، لذا لا يمكن حذفه نهائياً — قم بأرشفته بدلاً من ذلك"
      : "This product has been sold before, so it can't be deleted permanently — archive it instead";
  }
}
