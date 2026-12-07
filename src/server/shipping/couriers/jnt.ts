import { createHash } from "node:crypto";
import { CourierAuthError, CourierLabelUnavailableError, CourierProtocolError, CourierRequestError, CourierTrackingNotReadyError, type ShipmentRefusedError } from "./errors";
import { clampEventTime } from "./time";
import type {
  CourierEvent, CourierLabel, CourierProvider, CourierTransport, CreateShipmentInput, CreatedShipment, JntCredentials,
  Milestone, ProviderContext, ShipmentAddress, ShipmentRef, TrackResult, WebhookRequest,
} from "./types";
import { tokensEqual } from "./crypto";

/**
 * J&T Express Egypt — the "J&T OPEN PLATFORM", https://open.jtjms-eg.com.
 * The pages are hash routes rendered in the browser (#/apiDoc/index,
 * #/apiDoc/orderserve/{create,cancel,expressquery,statusFeedback},
 * #/apiDoc/logistics/{query,statusFeedback}, #/helpCenter); the facts below
 * were read from the site's own public page bundles. Items the docs do not
 * settle are marked UNVERIFIED and listed in the S6 design's ledger.
 */

/** #/apiDoc/index: production and sandbox hosts. */
const PRODUCTION = "https://openapi.jtjms-eg.com/webopenplatformapi/api";
const SANDBOX = "https://demoopenapi.jtjms-eg.com/webopenplatformapi/api";
/** #/apiDoc/index: the salt appended to the plain password before hashing. */
const PASSWORD_SALT = "jadada236t2";
/** Error codes listed on the create page that mean "your signature is wrong". */
const SIGNATURE_ERRORS = new Set(["145003031", "145003030"]);

export type JntAccountSettings = {
  sender: { name: string; phone: string; address: ShipmentAddress };
  /** kg per parcel; the catalogue has no weights. create page: 0.01–30. */
  defaultWeightKg: number;
};

const md5 = (s: string) => createHash("md5").update(s, "utf8");

/** Header digest (#/apiDoc/index): Base64(MD5(bizContent + privateKey)) over the raw MD5 bytes. */
export function jntHeaderDigest(bizContent: string, privateKey: string): string {
  return md5(bizContent + privateKey).digest("base64");
}

/** The password cipher (#/apiDoc/index): UPPER(hexMD5(password + "jadada236t2")). */
export function jntPasswordCipher(password: string): string {
  return md5(password + PASSWORD_SALT).digest("hex").toUpperCase();
}

/** Business digest inside bizContent: Base64(MD5(customerCode + passwordCipher + privateKey)). */
export function jntBusinessDigest(c: Pick<JntCredentials, "customerCode" | "password" | "privateKey">): string {
  return md5(c.customerCode + jntPasswordCipher(c.password) + c.privateKey).digest("base64");
}

/**
 * scanType → milestone. Chinese names are the documented list
 * (#/apiDoc/logistics/query); the English strings are the ones in the Egypt
 * sample response. UNVERIFIED (U11): the sample shows only five English
 * strings, so any other English text stays raw.
 */
const SCAN_TYPES: Record<string, Milestone> = {
  "快件揽收": "picked_up", "Pickup scan": "picked_up",
  "入仓扫描": "in_transit", "发件扫描": "in_transit", "到件扫描": "in_transit", "出仓扫描": "in_transit",
  "入库扫描": "in_transit", "出库扫描": "in_transit",
  "Sending scan": "in_transit", "Station arrival": "in_transit",
  "派件扫描": "out_for_delivery", "Delivery scan": "out_for_delivery",
  "快件签收": "delivered", "Signing scan": "delivered",
  "问题件扫描": "delivery_failed",
  "退件扫描": "returning",
  "退件签收": "returned",
  // Order status push (#/apiDoc/orderserve/statusFeedback).
  "已调派业务员": "awaiting_pickup",
  "已揽收": "picked_up", "已取件": "picked_up",
  "已取消": "cancelled",
};

export function jntMilestone(scanType: string | null | undefined): Milestone | null {
  if (!scanType) return null;
  return SCAN_TYPES[scanType.trim()] ?? null;
}

/**
 * J&T times are "YYYY-MM-DD HH:mm:ss" without a zone. UNVERIFIED (U16): read
 * as Africa/Cairo wall-clock time. An unparseable value falls back to now.
 */
export function parseJntTime(s: unknown): Date {
  if (typeof s !== "string") return new Date();
  const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/.exec(s.trim());
  if (!m) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? new Date() : d;
  }
  const asUtc = Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6]);
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Africa/Cairo", hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit",
  }).formatToParts(new Date(asUtc));
  const get = (t: string) => Number(parts.find((p) => p.type === t)?.value);
  const cairoAsUtc = Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
  return new Date(asUtc - (cairoAsUtc - asUtc));
}

type JntResponse = { code?: string | number; msg?: string; data?: unknown };

export class JntCourier implements CourierProvider {
  readonly code = "jnt" as const;
  private readonly base: string;

  constructor(
    private readonly creds: JntCredentials,
    private readonly ctx: ProviderContext,
    private readonly transport: CourierTransport,
    private readonly settings: JntAccountSettings | null,
  ) {
    this.base = ctx.environment === "sandbox" ? SANDBOX : PRODUCTION;
  }

  /** #/apiDoc/index + #/helpCenter demos: POST, form-encoded `bizContent`, headers apiAccount/digest/timestamp. */
  private async call(path: string, biz: Record<string, unknown>): Promise<unknown> {
    const bizContent = JSON.stringify(biz);
    const res = await this.transport.request({
      method: "POST",
      url: `${this.base}/${path}`,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        apiAccount: this.creds.apiAccount,
        digest: jntHeaderDigest(bizContent, this.creds.privateKey),
        timestamp: String(Date.now()),
      },
      body: new URLSearchParams({ bizContent }).toString(),
    });
    if (res.status === 401 || res.status === 403) throw new CourierAuthError("J&T");
    if (res.status < 200 || res.status >= 300) throw new CourierRequestError("J&T", res.status, null);
    let parsed: JntResponse;
    try {
      parsed = JSON.parse(res.body) as JntResponse;
    } catch {
      throw new CourierProtocolError("J&T", "response is not JSON");
    }
    const code = String(parsed.code ?? "");
    if (SIGNATURE_ERRORS.has(code)) throw new CourierAuthError("J&T");
    if (code !== "1") throw new CourierRequestError("J&T", res.status, typeof parsed.msg === "string" ? parsed.msg : null, code);
    return parsed.data;
  }

  /**
   * `itemsValue` is the cash to collect: the create page's field table gives it
   * as 「代收货款金额 (数值型)」, "cash-on-delivery collection amount (numeric)"
   * (English page: "Amount of payment (numeric)"), in `priceCurrency`; the
   * declared value is the per-item `items[].itemValue` and insurance is
   * `offerFee`. No documented COD cap, so nothing is refused here.
   */
  refusalFor(_codAmount: string): ShipmentRefusedError | null {
    return null;
  }

  /** `txlogisticId` (String(50), "Customer order number (pass the order number of the customer's own system)"): our shipment id. */
  clientReference(shipmentId: string, _orderNumber: number): string {
    return shipmentId;
  }

  /**
   * `order/getOrders` with `command: 1` ("customer order number query") and
   * `serialNumber: [txlogisticId]` → `data[] {txlogisticId, billCode,
   * orderStatus}`; orderStatus 104 is "has been cancelled". UNVERIFIED (U19):
   * the answer for an unknown txlogisticId is not documented; an empty or
   * non-matching list is read as "no booking".
   */
  async findByReference(reference: string): Promise<ShipmentRef | null> {
    const data = await this.call("order/getOrders", { ...this.businessAuth(), command: 1, serialNumber: [reference] }) as
      { txlogisticId?: string; billCode?: string; orderStatus?: number | string }[] | null;
    const hit = Array.isArray(data) ? data.find((o) => o?.txlogisticId === reference && o.billCode && Number(o.orderStatus) !== 104) : null;
    return hit ? { courierShipmentId: reference, trackingNumber: hit.billCode! } : null;
  }

  private businessAuth() {
    return { customerCode: this.creds.customerCode, digest: jntBusinessDigest(this.creds) };
  }

  /**
   * UNVERIFIED (U15): the docs have no "ping". A trace query for a waybill that
   * cannot exist exercises the signature: a signature error code is refused
   * credentials, a normal answer is a working account.
   */
  async testConnection(): Promise<void> {
    await this.call("logistics/trace", { billCodes: "UEG000000000000" });
  }

  /**
   * `order/addOrder` (#/apiDoc/orderserve/create). Required per the field table:
   * customerCode, digest, txlogisticId, expressType "EZ", deliveryType "04",
   * goodsType, weight (kg, 0.01–30), totalQuantity 1, operateType 1, sender,
   * receiver. COD is `itemsValue` in `priceCurrency`. UNVERIFIED (U9):
   * `orderType` "2" and `serviceType` "01" are taken from the page's samples and
   * error text, not its field table; `billCode` from the sample response.
   */
  async createShipment(input: CreateShipmentInput): Promise<CreatedShipment> {
    const sender = input.sender ?? this.settings?.sender;
    if (!sender) throw new CourierRequestError("J&T", 0, "the J&T account has no sender address — reconnect it in Settings → Couriers");
    const weight = this.settings?.defaultWeightKg ?? 1;
    const party = (p: { name: string; phone: string; address: ShipmentAddress }) => ({
      name: p.name, mobile: p.phone, phone: p.phone, countryCode: "EGY",
      prov: p.address.governorate, city: p.address.city, area: p.address.city,
      street: p.address.street, ...(p.address.building ? { building: p.address.building } : {}),
    });
    const data = await this.call("order/addOrder", {
      ...this.businessAuth(),
      txlogisticId: input.clientReference,
      expressType: "EZ",
      orderType: "2",
      serviceType: "01",
      deliveryType: "04",
      payType: "PP_PM",
      goodsType: "ITN16",
      weight: Math.min(30, Math.max(0.01, weight)),
      totalQuantity: 1,
      operateType: 1,
      itemsValue: input.codAmount,
      priceCurrency: "EGP",
      remark: [`ServeOS #${input.orderNumber}`, input.notes, input.address.landmark].filter(Boolean).join(" — ").slice(0, 200),
      sender: party(sender),
      receiver: party({ name: input.receiver.name, phone: input.receiver.phone, address: input.address }),
      items: [{ itemName: input.description.slice(0, 100), number: input.itemsCount }],
    }) as { billCode?: string; txlogisticId?: string } | null;
    if (!data?.billCode) throw new CourierProtocolError("J&T", "billCode missing from addOrder");
    return { courierShipmentId: data.txlogisticId ?? input.clientReference, trackingNumber: data.billCode, raw: data };
  }

  /** `order/printOrder` (#/apiDoc/orderserve/expressquery) → `data.base64EncodeContent`, a base64 PDF. */
  async getLabel(ref: ShipmentRef): Promise<CourierLabel> {
    const data = await this.call("order/printOrder", { ...this.businessAuth(), billCode: ref.trackingNumber, printSize: 0, printCod: 1 }) as { base64EncodeContent?: string } | null;
    const bytes = Buffer.from(data?.base64EncodeContent ?? "", "base64");
    if (bytes.subarray(0, 5).toString("latin1") !== "%PDF-") throw new CourierLabelUnavailableError("J&T");
    return { contentType: "application/pdf", bytes };
  }

  /** `order/cancelOrder` (#/apiDoc/orderserve/cancel). Allowed states UNVERIFIED (U10). */
  async cancelShipment(ref: ShipmentRef): Promise<void> {
    await this.call("order/cancelOrder", { ...this.businessAuth(), orderType: "2", txlogisticId: ref.courierShipmentId, reason: "Cancelled by the merchant" });
  }

  /** `logistics/trace` (#/apiDoc/logistics/query) → `data[] {billCode, details[] {scanTime, scanType, scanTypeCode, desc}}`. */
  async track(ref: ShipmentRef): Promise<TrackResult> {
    const data = await this.call("logistics/trace", { billCodes: ref.trackingNumber }) as { billCode?: string; details?: JntDetail[] }[] | null;
    const row = Array.isArray(data) ? data.find((d) => d.billCode === ref.trackingNumber) ?? data[0] : null;
    const latest = latestDetail(row?.details ?? []);
    // A fresh waybill has no scans yet. The trace page documents no special
    // answer for it (U19), so an empty list is "not ready", never a failure.
    if (!latest) throw new CourierTrackingNotReadyError("J&T");
    return { ...statusOf(latest), raw: row };
  }

  /**
   * Pushes carry the same apiAccount/digest/timestamp headers as requests
   * (#/apiDoc/logistics/statusFeedback). UNVERIFIED (U8): the page does not
   * state the verification rule; we require digest = Base64(MD5(bizContent +
   * privateKey)) and the account's own apiAccount.
   */
  verifyWebhook(req: WebhookRequest): boolean {
    const bizContent = new URLSearchParams(req.rawBody).get("bizContent");
    if (!bizContent) return false;
    if (req.headers.get("apiAccount") !== this.creds.apiAccount) return false;
    return tokensEqual(jntHeaderDigest(bizContent, this.creds.privateKey), req.headers.get("digest"));
  }

  /**
   * Trajectory push: `{billCode, txlogisticId, details[]}`; order-status push:
   * `{txlogisticId, billCode, scanType, time, reason, …}`. Either may arrive as
   * one object or a list.
   */
  parseWebhook(req: WebhookRequest): CourierEvent[] {
    const bizContent = new URLSearchParams(req.rawBody).get("bizContent");
    let biz: unknown;
    try {
      biz = JSON.parse(bizContent ?? "");
    } catch {
      throw new CourierProtocolError("J&T", "push without a JSON bizContent");
    }
    const items = (Array.isArray(biz) ? biz : [biz]) as Record<string, unknown>[];
    const events: CourierEvent[] = [];
    for (const item of items) {
      const billCode = typeof item?.billCode === "string" ? item.billCode : null;
      if (!billCode) continue;
      if (Array.isArray(item.details)) {
        for (const d of item.details as JntDetail[]) {
          const s = statusOf(d);
          events.push({ ...s, trackingNumber: billCode, dedupeKey: `${billCode}:trace:${d.scanTypeCode ?? d.scanType ?? ""}:${d.scanTime ?? ""}`, raw: d });
        }
      } else if (typeof item.scanType === "string") {
        events.push({
          trackingNumber: billCode, code: item.scanType, text: typeof item.reason === "string" ? item.reason : null,
          milestone: jntMilestone(item.scanType), occurredAt: clampEventTime(parseJntTime(item.time)),
          dedupeKey: `${billCode}:order:${item.scanType}:${String(item.time ?? "")}`, raw: item,
        });
      }
    }
    return events;
  }

  /** #/apiDoc/logistics/statusFeedback: the reply J&T expects. */
  webhookAck() {
    return { contentType: "application/json", body: JSON.stringify({ code: "1", msg: "success", data: "SUCCESS" }) };
  }

  /** UNVERIFIED (U12): read from jtexpress-eg.com's site bundle (`$route.query.waybillNo`), not a documented page. */
  trackingUrl(trackingNumber: string): string | null {
    return `https://www.jtexpress-eg.com/trajectoryQuery?waybillNo=${encodeURIComponent(trackingNumber)}`;
  }
}

type JntDetail = { scanTime?: string; scanType?: string; scanTypeCode?: string; desc?: string };

function statusOf(d: JntDetail) {
  const code = d.scanType ?? d.scanTypeCode ?? "unknown";
  return { code, text: d.desc ?? null, milestone: jntMilestone(d.scanType), occurredAt: clampEventTime(parseJntTime(d.scanTime)) };
}

function latestDetail(details: JntDetail[]): JntDetail | null {
  if (details.length === 0) return null;
  return [...details].sort((a, b) => parseJntTime(a.scanTime).getTime() - parseJntTime(b.scanTime).getTime()).at(-1)!;
}
