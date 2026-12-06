/** What a push says. `url` is relative — the service worker resolves it
 *  against the origin the device subscribed on, so a tenant's custom domain
 *  needs no special handling here. */
export type PushMessage = { title: string; body: string; url: string; tag: string };

export type PushTarget = { endpoint: string; p256dh: string; auth: string };

/**
 * The push service will never deliver to this subscription again, and the row
 * should be deleted:
 *
 *  - 404 / 410 — the subscription no longer exists (browser data cleared,
 *    permission revoked, expired).
 *  - 401 / 403 — the push service refuses OUR credentials for it. That is what
 *    a subscription made under a previous VAPID key answers after the key pair
 *    is rotated, and it does not heal: the browser must subscribe again.
 *
 * `statusCode` is kept so the caller can tell the two apart in its log — a
 * 401/403 on EVERY device is the signature of a wrong VAPID key, not of dead
 * devices. Any other failure is treated as transient and the row is kept.
 */
export class PushSubscriptionGoneError extends Error {
  constructor(public readonly statusCode: number) {
    super(`push subscription is gone (${statusCode})`);
    this.name = "PushSubscriptionGoneError";
  }
}

/** The statuses that mean "delete this subscription". */
export const GONE_STATUSES: readonly number[] = [401, 403, 404, 410];

/** Shaped like EmailProvider (src/server/email/provider.ts): a tiny interface,
 *  one concrete implementation behind it, a fake for tests. */
export interface PushProvider {
  readonly name: string;
  send(target: PushTarget, message: PushMessage): Promise<void>;
}

export class FakePushProvider implements PushProvider {
  readonly name = "fake";
  public sent: { subscription: PushTarget; message: PushMessage }[] = [];
  /** endpoint → the error its sends reject with. */
  public failFor = new Map<string, Error>();

  async send(target: PushTarget, message: PushMessage): Promise<void> {
    const failure = this.failFor.get(target.endpoint);
    if (failure) throw failure;
    this.sent.push({ subscription: target, message });
  }
}
