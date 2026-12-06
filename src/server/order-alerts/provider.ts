/** What a push says. `url` is relative — the service worker resolves it
 *  against the origin the device subscribed on, so a tenant's custom domain
 *  needs no special handling here. */
export type PushMessage = { title: string; body: string; url: string; tag: string };

export type PushTarget = { endpoint: string; p256dh: string; auth: string };

/** The push service answered 404/410: this browser's subscription no longer
 *  exists (uninstalled, permission revoked, expired). The row is dead weight
 *  and the caller deletes it. Any other failure is treated as transient. */
export class PushSubscriptionGoneError extends Error {
  constructor() {
    super("push subscription is gone");
    this.name = "PushSubscriptionGoneError";
  }
}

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
