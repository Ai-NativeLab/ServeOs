import type { TrackingRelayProviderName } from "./schema";

/**
 * The server-side relay's outbound edge (D8). Everything vendor-specific about
 * the wire lives here; `./relay` deals only in `PurchaseRelayPayload`.
 *
 * Formats (documentation read 2026-12-07):
 * - Meta Conversions API — developers.facebook.com/docs/marketing-api/conversions-api/using-the-api,
 *   …/parameters/server-event, …/parameters/customer-information-parameters,
 *   …/parameters/fbp-and-fbc, …/deduplicate-pixel-and-server-events.
 *   POST https://graph.facebook.com/{version}/{pixel}/events with `data` (JSON
 *   array), `access_token` and optional `test_event_code` as form fields (the
 *   documented curl form — the token stays out of the URL, so it cannot reach
 *   a log line that prints one).
 * - TikTok Events API 2.0 — POST https://business-api.tiktok.com/open_api/v1.3/event/track/,
 *   `Access-Token` header, JSON `{ event_source: "web", event_source_id, data: [...] }`
 *   (TikTok's own server GTM template, github.com/tiktok/gtm-template-eapi).
 */
export const META_GRAPH_VERSION = "v27.0";
export const TIKTOK_TRACK_URL = "https://business-api.tiktok.com/open_api/v1.3/event/track/";

/** One purchase as the relay stores it: values and hashes only, never a token. */
export type PurchaseRelayPayload = {
  eventId: string;
  /** Unix seconds. */
  eventTime: number;
  orderId: string;
  currency: string;
  value: number;
  items: { id: string; name: string; price: number; quantity: number }[];
  eventSourceUrl: string | null;
  referrer: string | null;
  user: {
    emailHash: string | null;
    metaPhoneHash: string | null;
    tiktokPhoneHash: string | null;
    externalIdHash: string | null;
    countryHash: string | null;
    clientIp: string | null;
    userAgent: string | null;
    fbc: string | null;
    fbp: string | null;
    ttclid: string | null;
    ttp: string | null;
  };
};

export type MetaCredentials = { pixelId: string; accessToken: string; testEventCode: string | null };
export type TiktokCredentials = { pixelCode: string; accessToken: string };

export const RELAY_EVENT_NAMES: Record<TrackingRelayProviderName, string> = { meta: "Purchase", tiktok: "CompletePayment" };

const compact = <T extends Record<string, unknown>>(o: T) =>
  Object.fromEntries(Object.entries(o).filter(([, v]) => v !== null && v !== undefined)) as Partial<T>;

export function buildMetaRequest(p: PurchaseRelayPayload, creds: MetaCredentials): { url: string; body: URLSearchParams } {
  const u = p.user;
  const event = {
    event_name: RELAY_EVENT_NAMES.meta,
    event_time: p.eventTime,
    event_id: p.eventId,
    event_source_url: p.eventSourceUrl,
    action_source: "website",
    user_data: compact({
      em: u.emailHash ? [u.emailHash] : null,
      ph: u.metaPhoneHash ? [u.metaPhoneHash] : null,
      external_id: u.externalIdHash ? [u.externalIdHash] : null,
      country: u.countryHash ? [u.countryHash] : null,
      client_ip_address: u.clientIp,
      client_user_agent: u.userAgent,
      fbc: u.fbc,
      fbp: u.fbp,
    }),
    custom_data: {
      currency: p.currency,
      value: p.value,
      content_type: "product",
      content_ids: p.items.map((i) => i.id),
      contents: p.items.map((i) => ({ id: i.id, quantity: i.quantity, item_price: i.price })),
      num_items: p.items.reduce((s, i) => s + i.quantity, 0),
      order_id: p.orderId,
    },
  };
  const body = new URLSearchParams();
  body.set("data", JSON.stringify([event]));
  body.set("access_token", creds.accessToken);
  if (creds.testEventCode) body.set("test_event_code", creds.testEventCode);
  return { url: `https://graph.facebook.com/${META_GRAPH_VERSION}/${creds.pixelId}/events`, body };
}

export function buildTiktokRequest(p: PurchaseRelayPayload, creds: TiktokCredentials): { url: string; headers: Record<string, string>; body: string } {
  const u = p.user;
  return {
    url: TIKTOK_TRACK_URL,
    headers: { "Content-Type": "application/json", "Access-Token": creds.accessToken },
    body: JSON.stringify({
      event_source: "web",
      event_source_id: creds.pixelCode,
      data: [{
        event: RELAY_EVENT_NAMES.tiktok,
        event_time: p.eventTime,
        event_id: p.eventId,
        user: compact({
          email: u.emailHash, phone: u.tiktokPhoneHash, external_id: u.externalIdHash,
          ttclid: u.ttclid, ttp: u.ttp, ip: u.clientIp, user_agent: u.userAgent,
        }),
        page: compact({ url: p.eventSourceUrl, referrer: p.referrer }),
        properties: {
          currency: p.currency,
          value: p.value,
          content_type: "product",
          order_id: p.orderId,
          contents: p.items.map((i) => ({ content_id: i.id, content_name: i.name, price: i.price, quantity: i.quantity })),
        },
      }],
    }),
  };
}

/** A send that did not land. `message` is safe to store: never the token. */
export class RelaySendError extends Error {
  constructor(message: string, readonly retryable: boolean) {
    super(message);
    this.name = "RelaySendError";
  }
}

export interface TrackingRelayProvider<C> {
  readonly name: TrackingRelayProviderName;
  send(payload: PurchaseRelayPayload, creds: C): Promise<void>;
}

export type RelayProviders = { meta: TrackingRelayProvider<MetaCredentials>; tiktok: TrackingRelayProvider<TiktokCredentials> };

function redact(text: string, secret: string): string {
  return (secret ? text.split(secret).join("[redacted]") : text).slice(0, 300);
}

async function failure(res: Response, secret: string): Promise<RelaySendError> {
  const text = await res.text().catch(() => "");
  // 429 and 5xx are worth retrying; any other 4xx is a request the vendor will
  // refuse again (bad token, bad pixel, malformed event): the relay stops at
  // once, records the status and alerts the owner (see ./relay recordAttempt).
  return new RelaySendError(`HTTP ${res.status}: ${redact(text, secret)}`, res.status === 429 || res.status >= 500);
}

export class MetaConversionsProvider implements TrackingRelayProvider<MetaCredentials> {
  readonly name = "meta" as const;
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}
  async send(payload: PurchaseRelayPayload, creds: MetaCredentials): Promise<void> {
    const { url, body } = buildMetaRequest(payload, creds);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: "POST", body, signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      throw new RelaySendError(`network: ${redact(e instanceof Error ? e.message : String(e), creds.accessToken)}`, true);
    }
    if (!res.ok) throw await failure(res, creds.accessToken);
  }
}

export class TiktokEventsProvider implements TrackingRelayProvider<TiktokCredentials> {
  readonly name = "tiktok" as const;
  constructor(private readonly fetchImpl: typeof fetch = fetch) {}
  async send(payload: PurchaseRelayPayload, creds: TiktokCredentials): Promise<void> {
    const { url, headers, body } = buildTiktokRequest(payload, creds);
    let res: Response;
    try {
      res = await this.fetchImpl(url, { method: "POST", headers, body, signal: AbortSignal.timeout(10_000) });
    } catch (e) {
      throw new RelaySendError(`network: ${redact(e instanceof Error ? e.message : String(e), creds.accessToken)}`, true);
    }
    if (!res.ok) throw await failure(res, creds.accessToken);
    // TikTok answers HTTP 200 with a non-zero `code` for a refused event.
    const json = (await res.json().catch(() => null)) as { code?: number; message?: string } | null;
    if (!json || json.code !== 0) {
      throw new RelaySendError(`code ${json?.code ?? "?"}: ${redact(json?.message ?? "unreadable response", creds.accessToken)}`, false);
    }
  }
}

/** Records every send; for tests and for environments with the relay disabled. */
export class FakeRelayProvider<C> implements TrackingRelayProvider<C> {
  readonly sent: { payload: PurchaseRelayPayload; creds: C }[] = [];
  failWith: RelaySendError | null = null;
  constructor(readonly name: TrackingRelayProviderName) {}
  async send(payload: PurchaseRelayPayload, creds: C): Promise<void> {
    if (this.failWith) throw this.failWith;
    this.sent.push({ payload, creds });
  }
}

/**
 * The providers the app uses. `TRACKING_RELAY_DISABLED=1` swaps in recording
 * fakes (local development, end-to-end runs), so a configured store never
 * reaches a vendor from a machine that should not.
 */
export function activeRelayProviders(): RelayProviders {
  if (process.env.TRACKING_RELAY_DISABLED === "1") {
    return { meta: new FakeRelayProvider<MetaCredentials>("meta"), tiktok: new FakeRelayProvider<TiktokCredentials>("tiktok") };
  }
  return { meta: new MetaConversionsProvider(), tiktok: new TiktokEventsProvider() };
}
