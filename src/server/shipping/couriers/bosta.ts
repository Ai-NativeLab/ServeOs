import { createHash } from "node:crypto";
import { areaKey } from "@/server/shipping/areas";
import { tokensEqual } from "./crypto";
import {
  CourierAddressUnsupportedError, CourierAuthError, CourierLabelUnavailableError, CourierProtocolError, CourierRequestError, ShipmentRefusedError,
} from "./errors";
import { clampEventTime, epochToDate } from "./time";
import type {
  BostaCredentials, CourierEvent, CourierLabel, CourierProvider, CourierTransport, CreateShipmentInput, CreatedShipment,
  Milestone, ProviderContext, ShipmentRef, TrackResult, TransportResponse, WebhookRequest,
} from "./types";

/** api.yaml `cod` (BusinessadddeliveryRequest): "The limit is 30,000 EGP". */
export const BOSTA_MAX_COD = 30_000;
/** Webhook page: 48 Terminated, 49 Canceled — a booking in either state is not ours to cancel again. */
const BOSTA_ENDED_STATES = new Set([48, 49]);

/**
 * Bosta (Egypt). Every rule below is from Bosta's public documentation —
 * https://docs.bosta.co (how-to pages) and the OpenAPI file it renders,
 * https://docs.bosta.co/api/api.yaml (info.version 2.0.0). Items the docs do
 * not settle are marked UNVERIFIED and listed in the S6 design's ledger.
 */

/** api.yaml `servers` + how-to pages use https://app.bosta.co/api/v2. */
const PRODUCTION = "https://app.bosta.co/api/v2";
/** UNVERIFIED (U1): only in Bosta's 2021 v0 Node SDK README (github.com/bostaapp/bosta-nodejs). */
const STAGING = "https://stg-app.bosta.co/api/v2";
/** format-bosta-address how-to: Egypt's countryId. */
const EGYPT_COUNTRY_ID = "60e4482c7cb7d4bc4849c4d5";
/** The header we ask Bosta to send back on webhooks (`webhookCustomHeaders`). */
export const BOSTA_WEBHOOK_HEADER = "X-ServeOS-Courier-Token";

/**
 * State codes as listed on https://docs.bosta.co/docs/how-to/get-delivery-status-via-webhook/
 * mapped to milestones. Codes the page lists but whose meaning for a forward
 * (SEND) delivery is not clear — 22, 23, 25, 40, 60, 100–105 — stay unmapped
 * and are shown raw.
 */
const SEND_STATES: Record<number, Milestone> = {
  10: "awaiting_pickup", // Pickup requested
  11: "awaiting_pickup", // Waiting for route
  20: "awaiting_pickup", // Route Assigned
  21: "picked_up", // Picked up from business
  24: "in_transit", // Received at warehouse
  30: "in_transit", // In transit between Hubs
  41: "out_for_delivery", // Picked up — "out for delivery for Send orders"
  45: "delivered", // Delivered
  46: "returned", // Returned to business
  47: "delivery_failed", // Exception
  48: "cancelled", // Terminated
  49: "cancelled", // Canceled
};

/**
 * `type` "RTO" (return to origin) on the webhook page: the parcel is on its way
 * back. 41 is "out for return" for RTO; 46 is the end of the return.
 */
export function bostaMilestone(state: number, type: string | null | undefined): Milestone | null {
  const t = (type ?? "SEND").toUpperCase();
  if (t === "RTO") {
    if (state === 46) return "returned";
    if (state === 48 || state === 49) return "cancelled";
    if ([20, 21, 24, 30, 41, 47].includes(state)) return "returning";
    return null;
  }
  if (t !== "SEND") return null; // exchange, customer-return pickup, … — not created by ServeOS
  return SEND_STATES[state] ?? null;
}

type BostaCity = { _id: string; name: string; nameAr?: string };

export class BostaCourier implements CourierProvider {
  readonly code = "bosta" as const;
  private readonly base: string;

  constructor(private readonly creds: BostaCredentials, private readonly ctx: ProviderContext, private readonly transport: CourierTransport) {
    this.base = ctx.environment === "sandbox" ? STAGING : PRODUCTION;
  }

  /**
   * api.yaml `BusinessadddeliveryRequest.type`: "deliver (10): COD must be
   * positive (Star collects money from customer)". The docs name no way to
   * ship a fully prepaid order through the API (U6 — omitting `cod` is not
   * allowed: it is required), so a prepaid order is refused rather than sent
   * with `cod: 0` against the documented rule. `cod` is capped at 30,000 EGP.
   */
  refusalFor(codAmount: string): ShipmentRefusedError | null {
    const cod = Number(codAmount);
    if (!(cod > 0)) {
      return new ShipmentRefusedError("prepaid_unsupported",
        "Bosta needs a cash-on-delivery amount for every delivery, and its API documents no way to ship an order that was paid in advance. Book this order in Bosta's dashboard, or send it with another courier.");
    }
    if (cod > BOSTA_MAX_COD) {
      return new ShipmentRefusedError("cod_limit", `Bosta collects at most ${BOSTA_MAX_COD.toLocaleString("en")} EGP on delivery; this order's cash on delivery is ${codAmount}.`);
    }
    return null;
  }

  /** Unique per shipment (api.yaml `businessReference`: "An ID that uniquely identifies the order to your business"). */
  clientReference(shipmentId: string, orderNumber: number): string {
    return `ServeOS-${orderNumber}-${shipmentId}`;
  }

  /**
   * `POST /deliveries/search {businessReference}` (api.yaml DeliverySearchParams:
   * "Business reference to be searched for."). UNVERIFIED (U18): the response's
   * `data` is typed as one object in the spec, with no list schema; a single
   * delivery, an array, and `data.deliveries[]` are all read, and only an exact
   * reference match in a state other than Terminated/Canceled counts.
   */
  async findByReference(reference: string): Promise<ShipmentRef | null> {
    const res = await this.call("POST", "/deliveries/search", { businessReference: reference });
    const data = (parse(res.body) as { data?: unknown } | null)?.data;
    type Found = { _id?: string; trackingNumber?: string | number; businessReference?: string; state?: { code?: number } };
    const list: Found[] = Array.isArray(data) ? data
      : data && typeof data === "object" && Array.isArray((data as { deliveries?: unknown }).deliveries) ? (data as { deliveries: Found[] }).deliveries
      : data && typeof data === "object" ? [data as Found] : [];
    const hit = list.find((d) => d && d.businessReference === reference && d._id && d.trackingNumber !== undefined
      && !(typeof d.state?.code === "number" && BOSTA_ENDED_STATES.has(d.state.code)));
    return hit ? { courierShipmentId: String(hit._id), trackingNumber: String(hit.trackingNumber) } : null;
  }

  /** get-your-api-key: `Authorization: <YOUR_API_KEY>`, no Bearer prefix. */
  private headers(): Record<string, string> {
    return { Authorization: this.creds.apiKey, "Content-Type": "application/json", Accept: "application/json" };
  }

  private async call(method: "GET" | "POST" | "DELETE", path: string, body?: unknown): Promise<TransportResponse> {
    const res = await this.transport.request({
      method, url: `${this.base}${path}`, headers: this.headers(),
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    if (res.status === 401 || res.status === 403) throw new CourierAuthError("Bosta");
    if (res.status < 200 || res.status >= 300) throw new CourierRequestError("Bosta", res.status, errorMessage(res.body));
    return res;
  }

  /**
   * UNVERIFIED (U14): `GET /pickup-locations` ("List business pickup-locations")
   * is the lightest business-scoped read in api.yaml; the file's global security
   * names a Bearer scheme, while the how-to pages send the raw API key. A 401/403
   * is read as refused credentials.
   */
  async testConnection(): Promise<void> {
    await this.call("GET", "/pickup-locations");
  }

  /** `GET /cities?countryId=` → `data.list[] {_id, name, nameAr}` (api.yaml). Matched with areaKey on either name. */
  private async cityFor(governorate: string): Promise<BostaCity> {
    const res = await this.call("GET", `/cities?countryId=${EGYPT_COUNTRY_ID}`);
    const list = (parse(res.body) as { data?: { list?: BostaCity[] } })?.data?.list;
    if (!Array.isArray(list)) throw new CourierProtocolError("Bosta", "cities list missing");
    const want = areaKey(governorate);
    const city = list.find((c) => areaKey(c.name) === want || (c.nameAr && areaKey(c.nameAr) === want));
    if (!city) throw new CourierAddressUnsupportedError("Bosta", governorate);
    return city;
  }

  /**
   * `POST /deliveries?apiVersion=1` (api.yaml `BusinessadddeliveryRequest`):
   * required `type` and `cod`; type 10 = deliver; `cod` in EGP ("The limit is
   * 30,000 EGP"); `dropOffAddress` needs `firstLine` (> 5 chars) and `city`, plus
   * `districtId` or `districtName` + `cityId`; `receiver` needs `firstName` and
   * `phone`. Per-delivery `webhookUrl` + `webhookCustomHeaders` (webhook how-to).
   * Response `data._id`, `data.trackingNumber`.
   */
  async createShipment(input: CreateShipmentInput): Promise<CreatedShipment> {
    const refusal = this.refusalFor(input.codAmount);
    if (refusal) throw refusal;
    const city = await this.cityFor(input.address.governorate);
    const [firstName, ...rest] = input.receiver.name.trim().split(/\s+/);
    const firstLine = input.address.street.trim().length > 5
      ? input.address.street.trim()
      : `${input.address.street.trim()}, ${input.address.city.trim()}`;
    const body: Record<string, unknown> = {
      type: 10,
      cod: Number(input.codAmount),
      businessReference: input.clientReference,
      specs: { packageDetails: { itemsCount: input.itemsCount, description: input.description.slice(0, 200) } },
      dropOffAddress: {
        city: city.name,
        cityId: city._id,
        districtName: input.address.city.trim(),
        firstLine,
        ...(input.address.building ? { secondLine: input.address.building } : {}),
      },
      receiver: { firstName: firstName || input.receiver.name, ...(rest.length ? { lastName: rest.join(" ") } : {}), phone: input.receiver.phone },
      ...(input.notes || input.address.landmark ? { notes: [input.notes, input.address.landmark].filter(Boolean).join(" — ").slice(0, 500) } : {}),
      ...(input.webhook ? { webhookUrl: input.webhook.url, webhookCustomHeaders: { [input.webhook.headerName]: input.webhook.token } } : {}),
    };
    const res = await this.call("POST", "/deliveries?apiVersion=1", body);
    const data = (parse(res.body) as { data?: { _id?: string; trackingNumber?: string | number } })?.data;
    if (!data?._id || data.trackingNumber === undefined) throw new CourierProtocolError("Bosta", "delivery id or tracking number missing");
    return { courierShipmentId: data._id, trackingNumber: String(data.trackingNumber), raw: data };
  }

  /**
   * `POST /deliveries/mass-awb {trackingNumbers, requestedAwbType, lang}`;
   * print-awbs how-to: up to 50 → "a base64-encoded PDF". UNVERIFIED (U2): the
   * spec gives no response schema, so a JSON `data` string and a bare base64
   * body are both accepted; anything that does not decode to a PDF is refused.
   */
  async getLabel(ref: ShipmentRef): Promise<CourierLabel> {
    const res = await this.call("POST", "/deliveries/mass-awb", { trackingNumbers: ref.trackingNumber, requestedAwbType: "A6", lang: "ar" });
    const parsed = parse(res.body) as { data?: unknown } | string | null;
    const b64 = typeof parsed === "string" ? parsed
      : parsed && typeof parsed === "object" && typeof parsed.data === "string" ? parsed.data
      : res.body.trim();
    const bytes = Buffer.from(b64.replace(/^data:application\/pdf;base64,/, ""), "base64");
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw new CourierLabelUnavailableError("Bosta");
    return { contentType: "application/pdf", bytes };
  }

  /** `DELETE /deliveries/business/{trackingNumber}/terminate` (api.yaml). Allowed states UNVERIFIED (U3). */
  async cancelShipment(ref: ShipmentRef): Promise<void> {
    await this.call("DELETE", `/deliveries/business/${encodeURIComponent(ref.trackingNumber)}/terminate`);
  }

  /** `GET /deliveries/business/{trackingNumber}` → `state {code, value}`, `type {code, value}` (api.yaml). */
  async track(ref: ShipmentRef): Promise<TrackResult> {
    const res = await this.call("GET", `/deliveries/business/${encodeURIComponent(ref.trackingNumber)}`);
    const data = (parse(res.body) as { data?: { state?: { code?: number; value?: string }; type?: { value?: string } | string; updatedAt?: string } })?.data;
    const code = data?.state?.code;
    if (typeof code !== "number") throw new CourierProtocolError("Bosta", "delivery state missing");
    const type = typeof data?.type === "string" ? data.type : data?.type?.value;
    const at = data?.updatedAt ? new Date(data.updatedAt) : new Date();
    return {
      code: String(code), text: data?.state?.value ?? null, milestone: bostaMilestone(code, type),
      occurredAt: clampEventTime(Number.isNaN(at.getTime()) ? new Date() : at), raw: data,
    };
  }

  /**
   * The webhook how-to documents no signature: only custom headers chosen by
   * the business. We register `X-ServeOS-Courier-Token` per delivery and compare
   * it in constant time.
   */
  verifyWebhook(req: WebhookRequest): boolean {
    return tokensEqual(this.ctx.webhookToken, req.headers.get(BOSTA_WEBHOOK_HEADER));
  }

  /**
   * Payload (webhook how-to): `_id`, `trackingNumber`, `state` (Number), `type`
   * (String), `timeStamp` (Number), `cod`, `exceptionReason`, `exceptionCode`,
   * `businessReference`, `numberOfAttempts`.
   */
  parseWebhook(req: WebhookRequest): CourierEvent[] {
    const body = parse(req.rawBody) as Record<string, unknown> | null;
    if (!body || typeof body !== "object") throw new CourierProtocolError("Bosta", "webhook body is not JSON");
    const state = typeof body.state === "number" ? body.state : Number(body.state);
    const tracking = body.trackingNumber;
    if (!Number.isFinite(state) || (typeof tracking !== "string" && typeof tracking !== "number")) {
      throw new CourierProtocolError("Bosta", "webhook without state or trackingNumber");
    }
    // `timeStamp`: the webhook page types it Number with no unit; its sample
    // (1689252908261) is milliseconds. Seconds are told apart by magnitude, and
    // the result is clamped to a window around now (review item 2).
    const ts = typeof body.timeStamp === "number" ? body.timeStamp : Number(body.timeStamp);
    const occurredAt = clampEventTime(epochToDate(body.timeStamp) ?? new Date());
    const type = typeof body.type === "string" ? body.type : null;
    const reason = typeof body.exceptionReason === "string" ? body.exceptionReason : null;
    return [{
      trackingNumber: String(tracking),
      code: String(state),
      text: reason,
      milestone: bostaMilestone(state, type),
      occurredAt,
      dedupeKey: `${tracking}:${state}:${type ?? ""}:${Number.isFinite(ts) ? ts : sha(req.rawBody)}`,
      raw: body,
    }];
  }

  webhookAck() {
    return { contentType: "application/json", body: JSON.stringify({ success: true }) };
  }

  /**
   * UNVERIFIED (U5): Bosta documents no per-shipment tracking URL; its pages
   * link https://bosta.co/tracking-shipments only. We link that page and show
   * the number; no parameter is invented.
   */
  trackingUrl(_trackingNumber: string): string | null {
    return "https://bosta.co/tracking-shipments";
  }
}

function parse(body: string): unknown {
  try {
    return JSON.parse(body);
  } catch {
    return null;
  }
}

function errorMessage(body: string): string | null {
  const p = parse(body) as { message?: unknown } | null;
  return p && typeof p.message === "string" ? p.message : null;
}

function sha(s: string): string {
  return createHash("sha256").update(s).digest("hex").slice(0, 16);
}
