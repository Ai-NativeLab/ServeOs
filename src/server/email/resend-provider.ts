import { EmailNotConfiguredError, type EmailMessage, type EmailProvider } from "./provider";

const RESEND_API = "https://api.resend.com/emails";

/**
 * The first concrete EmailProvider (roadmap D7). One HTTP call per send;
 * Resend deduplicates on the Idempotency-Key header, which carries the outbox
 * row id — a retried identical request cannot become a second email.
 */
export class ResendEmailProvider implements EmailProvider {
  readonly name = "resend";

  async send(message: EmailMessage): Promise<{ providerMessageId: string }> {
    const key = process.env.RESEND_API_KEY;
    if (!key) throw new EmailNotConfiguredError("RESEND_API_KEY is not set");

    const res = await fetch(RESEND_API, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${key}`,
        "Content-Type": "application/json",
        "Idempotency-Key": message.idempotencyKey,
      },
      body: JSON.stringify({
        from: message.from,
        to: [message.to],
        ...(message.replyTo ? { reply_to: message.replyTo } : {}),
        subject: message.subject,
        html: message.html,
        ...(message.headers && Object.keys(message.headers).length > 0 ? { headers: message.headers } : {}),
      }),
    });
    if (!res.ok) {
      // Never include the API key or the raw response body in the thrown message.
      // 401 is a missing/revoked key and 403 an unverified sending domain or a
      // restricted key: both are the deployment's configuration, not this email.
      if (res.status === 401 || res.status === 403) {
        throw new EmailNotConfiguredError(`Resend rejected the request (${res.status}): check RESEND_API_KEY and the sending domain`);
      }
      throw new Error(`Resend send failed: ${res.status}`);
    }
    const json = (await res.json()) as { id?: string };
    if (!json.id) throw new Error("Resend returned no message id");
    return { providerMessageId: json.id };
  }
}
