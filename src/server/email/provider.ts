import type { EmailEventType } from "@/server/notifications/schema";

export type EmailMessage = {
  from: string;
  replyTo?: string;
  to: string;
  subject: string;
  html: string;
  /** The outbox row id. The provider deduplicates a retried identical request
   *  on this key, closing the crash-after-accept double-send window. */
  idempotencyKey: string;
  /** Extra headers. Marketing email (#229) sets `List-Unsubscribe` and
   *  `List-Unsubscribe-Post` (RFC 8058 one-click). Absent everywhere else. */
  headers?: Record<string, string>;
};

/**
 * The provider cannot send ANYTHING until an operator fixes the deployment: a
 * missing or rejected API key, an unverified sending domain. Distinct from a
 * send that failed, because retrying does not help and the message itself is
 * fine — the outbox worker leaves such a row queued without spending one of
 * its attempts. The message names the setting, never its value.
 */
export class EmailNotConfiguredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EmailNotConfiguredError";
  }
}

/** Shaped like BillingProvider (src/server/billing/provider.ts): a tiny
 *  interface, one concrete implementation behind it, env-selected once. */
export interface EmailProvider {
  readonly name: string;
  send(message: EmailMessage): Promise<{ providerMessageId: string }>;
}

export type ParsedEmailEvent = {
  provider: string;
  providerMessageId: string;
  providerEventId: string;
  eventType: EmailEventType;
  raw: Record<string, unknown>;
};
