/** What a push says. `url` is relative — the service worker resolves it
 *  against the origin the device subscribed on, so a tenant's custom domain
 *  needs no special handling here. */
export type PushMessage = { title: string; body: string; url: string; tag: string };

export type PushTarget = { endpoint: string; p256dh: string; auth: string };

/**
 * 404 / 410 — the subscription no longer exists at the push service (browser
 * data cleared, permission revoked, expired). It will never deliver again and
 * the row is deleted.
 */
export class PushSubscriptionGoneError extends Error {
  constructor(public readonly statusCode: number) {
    super(`push subscription is gone (${statusCode})`);
    this.name = "PushSubscriptionGoneError";
  }
}

/**
 * 401 / 403 — the push service refused OUR credentials: the VAPID signature,
 * key or subject. This says nothing about the device. A mis-deployed
 * `VAPID_PRIVATE_KEY` makes every device in every tenant answer this way, so
 * it must NEVER lead to a deletion — the caller logs it, stops the fan-out,
 * and leaves every row where it is.
 */
export class PushCredentialsRejectedError extends Error {
  constructor(public readonly statusCode: number) {
    super(`push service rejected our VAPID credentials (${statusCode})`);
    this.name = "PushCredentialsRejectedError";
  }
}

export const GONE_STATUSES: readonly number[] = [404, 410];
export const CREDENTIAL_STATUSES: readonly number[] = [401, 403];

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
  /** Every endpoint a send was attempted for, failed or not. */
  public attempts: string[] = [];

  async send(target: PushTarget, message: PushMessage): Promise<void> {
    this.attempts.push(target.endpoint);
    const failure = this.failFor.get(target.endpoint);
    if (failure) throw failure;
    this.sent.push({ subscription: target, message });
  }
}
