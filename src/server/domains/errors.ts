import { DomainError, type Locale } from "@/shared/errors";
import type { HostnameRejection } from "./hostname";

const REJECTION_EN: Record<HostnameRejection, string> = {
  empty: "Enter a domain, for example www.yourstore.com.",
  invalid: "That doesn't look like a domain name. Enter it like www.yourstore.com, without http:// or a path.",
  ip_address: "Enter a domain name, not an IP address.",
  reserved: "That address belongs to the platform. Enter a domain you own.",
};
const REJECTION_AR: Record<HostnameRejection, string> = {
  empty: "أدخل نطاقًا، مثل www.yourstore.com.",
  invalid: "هذا لا يبدو اسم نطاق. أدخله بهذا الشكل www.yourstore.com بدون http:// أو مسار.",
  ip_address: "أدخل اسم نطاق، وليس عنوان IP.",
  reserved: "هذا العنوان تابع للمنصة. أدخل نطاقًا تملكه.",
};

export class InvalidDomainError extends DomainError {
  readonly code = "domain_invalid";
  constructor(public readonly reason: HostnameRejection) {
    super(`Invalid custom domain (${reason})`);
    this.name = "InvalidDomainError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? REJECTION_AR[this.reason] : REJECTION_EN[this.reason];
  }
}

/** The host is already connected to a store here, or to another project at
 *  the provider. Deliberately does not say which. */
export class DomainTakenError extends DomainError {
  readonly code = "domain_taken";
  constructor(public readonly hostname: string) {
    super(`Domain already in use: ${hostname}`);
    this.name = "DomainTakenError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `النطاق ${this.hostname} متصل بالفعل بمتجر آخر أو بموقع آخر. أزله من هناك أولًا.`
      : `${this.hostname} is already connected to another store or site. Remove it there first.`;
  }
}

export class DomainAlreadyConfiguredError extends DomainError {
  readonly code = "domain_already_configured";
  constructor() {
    super("This store already has a custom domain");
    this.name = "DomainAlreadyConfiguredError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "لمتجرك نطاق خاص بالفعل. أزله أولًا لإضافة نطاق آخر."
      : "Your store already has a custom domain. Remove it first to add a different one.";
  }
}

export class NoCustomDomainError extends DomainError {
  readonly code = "domain_missing";
  constructor() {
    super("This store has no custom domain");
    this.name = "NoCustomDomainError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "لا يوجد نطاق خاص لمتجرك." : "Your store has no custom domain.";
  }
}

/** No provider is configured on this environment (spec D10). */
export class DomainsNotConfiguredError extends DomainError {
  readonly code = "domains_not_configured";
  constructor() {
    super("Custom domains are not configured on this environment");
    this.name = "DomainsNotConfiguredError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "النطاقات الخاصة غير متاحة على هذه البيئة حاليًا."
      : "Custom domains aren't available on this environment yet.";
  }
}

/** The provider refused the host as a domain (its own validation). */
export class ProviderRejectedDomainError extends DomainError {
  readonly code = "domain_rejected";
  constructor(public readonly hostname: string) {
    super(`Provider rejected domain: ${hostname}`);
    this.name = "ProviderRejectedDomainError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `لم يقبل مزوّد الاستضافة النطاق ${this.hostname}. تحقق من كتابته.`
      : `The hosting provider didn't accept ${this.hostname}. Check the spelling.`;
  }
}

/** The provider could not be reached or answered unexpectedly. Carries the
 *  HTTP status only — never a response body, which could echo credentials. */
export class DomainProviderError extends DomainError {
  readonly code = "domain_provider_error";
  constructor(public readonly operation: string, public readonly status: number | null) {
    super(`Domain provider ${operation} failed${status === null ? "" : ` (HTTP ${status})`}`);
    this.name = "DomainProviderError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? "تعذر الوصول إلى مزوّد الاستضافة الآن. حاول مرة أخرى بعد قليل."
      : "We couldn't reach the hosting provider just now. Try again in a minute.";
  }
}
