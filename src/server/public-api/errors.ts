import { DomainError, type Locale } from "@/shared/errors";

export class InvalidApiKeyInputError extends DomainError {
  readonly code = "invalid_api_key_input";
  constructor(public reason: string) {
    super(`Invalid API key input: ${reason}`);
    this.name = "InvalidApiKeyInputError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "بيانات المفتاح غير صالحة" : this.reason;
  }
}

export class ApiKeyLimitError extends DomainError {
  readonly code = "api_key_limit";
  constructor(public limit: number) {
    super(`At most ${limit} active API keys per business`);
    this.name = "ApiKeyLimitError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar"
      ? `الحد الأقصى ${this.limit} مفاتيح نشطة`
      : `You can have at most ${this.limit} active API keys. Revoke one first.`;
  }
}

export class ApiKeyNotFoundError extends DomainError {
  readonly code = "api_key_not_found";
  constructor() {
    super("API key not found");
    this.name = "ApiKeyNotFoundError";
  }
  messageFor(locale: Locale): string {
    return locale === "ar" ? "المفتاح غير موجود" : "API key not found";
  }
}

/**
 * The single error type a public API handler throws to produce a response.
 * `message` is client-facing and must never carry a secret, a hash or a stack.
 */
export class PublicApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details?: Record<string, unknown>,
    public readonly headers?: Record<string, string>,
  ) {
    super(message);
    this.name = "PublicApiError";
  }
}

export const notFound = (what = "Resource") => new PublicApiError(404, "not_found", `${what} not found.`);
