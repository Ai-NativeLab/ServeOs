import type { PushProvider } from "./provider";
import { WebPushProvider, type VapidConfig } from "./web-push-provider";

/**
 * VAPID identity, from the environment:
 *
 *   VAPID_PUBLIC_KEY   URL-safe base64 public key — also handed to browsers
 *   VAPID_PRIVATE_KEY  URL-safe base64 private key — server only
 *   VAPID_SUBJECT      `mailto:` address or https URL the push service may
 *                      contact; optional, falls back to https://$ROOT_DOMAIN
 *
 * Generate a pair with `npx web-push generate-vapid-keys`. Missing any piece
 * means push is OFF: no provider, nothing offered to the browser, nothing sent.
 */
export function vapidConfig(env: NodeJS.ProcessEnv = process.env): VapidConfig | null {
  const publicKey = env.VAPID_PUBLIC_KEY?.trim();
  const privateKey = env.VAPID_PRIVATE_KEY?.trim();
  const subject = env.VAPID_SUBJECT?.trim() || (env.ROOT_DOMAIN ? `https://${env.ROOT_DOMAIN}` : "");
  if (!publicKey || !privateKey || !subject) return null;
  return { publicKey, privateKey, subject };
}

/** The key a browser subscribes with, or null when push is not configured —
 *  which is what hides the subscribe control. */
export function vapidPublicKey(env: NodeJS.ProcessEnv = process.env): string | null {
  return vapidConfig(env)?.publicKey ?? null;
}

let override: PushProvider | null | undefined;

/** Test seam: route every send through `provider` (or `null` for "not
 *  configured") until the returned function is called. */
export function usePushProvider(provider: PushProvider | null): () => void {
  override = provider;
  return () => { override = undefined; };
}

export function activePushProvider(): PushProvider | null {
  if (override !== undefined) return override;
  const vapid = vapidConfig();
  return vapid ? new WebPushProvider(vapid) : null;
}
