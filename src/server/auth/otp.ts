import { randomInt } from "node:crypto";
import { createI18n, type Locale } from "@/lib/i18n";
import { activeEmailProvider, defaultSender, type EmailProvider } from "@/server/email";
import { codeBlock, emailShell, footnote, formatDuration, paragraph } from "@/server/email/layout";
import type { WhatsAppProvider } from "@/server/whatsapp/provider";
import type { WhatsappAccount } from "@/server/whatsapp/schema";
import { hashPassword, verifyPassword } from "./password";

/**
 * One-time codes: the primitives (generate, hash, verify) and the delivery
 * channels behind one interface. Persistence, expiry bookkeeping and the
 * attempt limit belong to whoever issues a code — for a customer's phone
 * number that is `@/server/customers/phone-verification`.
 *
 * WHAT WORKS TODAY: `EmailOtpProvider`. It mails the code to the account's
 * address, so a confirmed code proves the account holder asked for it — not
 * that they hold the handset.
 *
 * WHAT WAITS: `WhatsAppOtpProvider` is complete against the existing WhatsApp
 * provider seam but is OFF unless `OTP_CHANNEL=whatsapp`. Two things outside
 * this module have to land first (R3): a sender the platform may use for
 * codes, and an approved authentication TEMPLATE — Meta rejects a free-form
 * text to anyone who has not messaged the sender in the last 24 hours, and
 * `OutboundMessage` has no template kind yet. Until then a WhatsApp code only
 * reaches a customer who is already in a live chat with the sender.
 */

export const OTP_LENGTH = 6;
/** A code is good for ten minutes. */
export const OTP_TTL_MS = 10 * 60_000;
/** Wrong guesses allowed per code before it is locked. */
export const OTP_MAX_ATTEMPTS = 5;

/** A uniformly random numeric code from the OS generator, zero-padded. */
export function generateOtpCode(): string {
  return randomInt(0, 10 ** OTP_LENGTH).toString().padStart(OTP_LENGTH, "0");
}

/**
 * Salted scrypt, the password hasher. A six-digit code has a million possible
 * values, so a bare digest would fall to anyone who could read the table; the
 * slow salted hash, the ten-minute life and the attempt limit together are
 * what make a stored code useless.
 */
export function hashOtpCode(code: string): Promise<string> {
  return hashPassword(code);
}

/** Constant-time comparison of a submitted code against a stored hash. */
export function verifyOtpCode(code: string, hash: string): Promise<boolean> {
  return verifyPassword(code, hash);
}

export type OtpChannel = "email" | "whatsapp";

export type OtpMessage = {
  /** Where the channel delivers: an email address, or a WhatsApp id (country code + number, digits only). */
  to: string;
  code: string;
  /** The language the recipient reads the store in. */
  locale: Locale;
  storeName: string;
  ttlMs: number;
  /** Stable per issued code, so a retried send cannot become a second message. */
  idempotencyKey: string;
  /**
   * What the code authorises. Default: confirming a phone number. `till_spend`
   * (loyalty, review #3): paying `amount` from the customer's balance at a
   * till — the message names the amount so the customer knows what they are
   * agreeing to before they read the code out.
   */
  purpose?: "phone_verification" | "till_spend";
  amount?: string;
};

export interface OtpProvider {
  readonly channel: OtpChannel;
  send(message: OtpMessage): Promise<void>;
}

/** Delivers the code by email, through whichever `EmailProvider` is active. */
export class EmailOtpProvider implements OtpProvider {
  readonly channel = "email" as const;
  constructor(private readonly email: EmailProvider = activeEmailProvider()) {}

  async send(message: OtpMessage): Promise<void> {
    const i18n = createI18n(message.locale);
    const { t } = i18n;
    await this.email.send({
      from: defaultSender(),
      to: message.to,
      subject: t("email.otp.subject", { store: message.storeName }),
      html: emailShell(i18n, t("email.otp.heading"), [
        paragraph(t("email.otp.body")),
        codeBlock(message.code),
        footnote(t("email.otp.expiry", { duration: formatDuration(i18n, message.ttlMs) })),
      ]),
      idempotencyKey: message.idempotencyKey,
    });
  }
}

/**
 * Delivers the code as a WhatsApp text from `sender`, through the same
 * `WhatsAppProvider` every other WhatsApp message uses. Not selected unless
 * `OTP_CHANNEL=whatsapp` — see the note at the top of this file for what has
 * to exist before it can be relied on.
 */
export class WhatsAppOtpProvider implements OtpProvider {
  readonly channel = "whatsapp" as const;
  constructor(private readonly whatsapp: WhatsAppProvider, private readonly sender: WhatsappAccount) {}

  async send(message: OtpMessage): Promise<void> {
    const i18n = createI18n(message.locale);
    const duration = formatDuration(i18n, message.ttlMs);
    await this.whatsapp.send(this.sender, message.to, {
      kind: "text",
      body: message.purpose === "till_spend"
        ? i18n.t("otp.tillSpendMessage", { store: message.storeName, code: message.code, amount: message.amount ?? "", duration })
        : i18n.t("otp.whatsappMessage", { store: message.storeName, code: message.code, duration }),
    });
  }
}

/** The channel configuration asks for. Email unless WhatsApp is switched on explicitly. */
export function configuredOtpChannel(env: Record<string, string | undefined> = process.env): OtpChannel {
  return env.OTP_CHANNEL === "whatsapp" ? "whatsapp" : "email";
}
