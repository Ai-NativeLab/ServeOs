import {
  CREDENTIAL_STATUSES, GONE_STATUSES, PushCredentialsRejectedError, PushSubscriptionGoneError,
  type PushMessage, type PushProvider, type PushTarget } from "./provider";

export type VapidConfig = { publicKey: string; privateKey: string; subject: string };

/** A new order is only news for a little while: if the device is unreachable
 *  for longer than this the push service drops the message rather than
 *  delivering a stale "new order" hours later. */
const TTL_SECONDS = 10 * 60;
/** Per-device socket budget. The whole fan-out is capped again by the caller. */
const SEND_TIMEOUT_MS = 2_500;

/**
 * Web Push over VAPID, through the `web-push` package. Imported lazily so a
 * deployment without keys — and every test — never loads it.
 */
export class WebPushProvider implements PushProvider {
  readonly name = "web-push";
  constructor(private readonly vapid: VapidConfig) {}

  async send(target: PushTarget, message: PushMessage): Promise<void> {
    const webpush = (await import("web-push")).default;
    try {
      await webpush.sendNotification(
        { endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } },
        JSON.stringify(message),
        { vapidDetails: this.vapid, TTL: TTL_SECONDS, urgency: "high", timeout: SEND_TIMEOUT_MS },
      );
    } catch (e) {
      const status = (e as { statusCode?: unknown })?.statusCode;
      if (typeof status === "number" && GONE_STATUSES.includes(status)) throw new PushSubscriptionGoneError(status);
      if (typeof status === "number" && CREDENTIAL_STATUSES.includes(status)) throw new PushCredentialsRejectedError(status);
      throw e;
    }
  }
}
