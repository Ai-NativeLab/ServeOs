/**
 * The courier seam (S6). Everything a courier integration does goes through
 * `CourierProvider`; everything it sends over the network goes through
 * `CourierTransport`, so tests and local development never reach a courier.
 * Spec: docs/moai/specs/2026-12-08-shipping-couriers-design.md (D1).
 */
import type { ShipmentRefusedError } from "./errors";

export const COURIER_CODES = ["fake", "bosta", "jnt"] as const;
export type CourierCode = (typeof COURIER_CODES)[number];

export function isCourierCode(v: string): v is CourierCode {
  return (COURIER_CODES as readonly string[]).includes(v);
}

/**
 * A courier status normalised for ServeOS. Null (never a guess) for a raw
 * status the provider's documented mapping does not cover.
 */
export const MILESTONES = [
  "awaiting_pickup", "picked_up", "in_transit", "out_for_delivery",
  "delivery_failed", "delivered", "returning", "returned", "cancelled",
] as const;
export type Milestone = (typeof MILESTONES)[number];

export type CourierEnvironment = "production" | "sandbox";

/** The minimal HTTP surface providers use. */
export type TransportRequest = {
  method: "GET" | "POST" | "DELETE";
  url: string;
  headers: Record<string, string>;
  body?: string;
};
export type TransportResponse = { status: number; body: string };

export interface CourierTransport {
  request(req: TransportRequest): Promise<TransportResponse>;
}

export type ShipmentAddress = {
  governorate: string;
  city: string;
  street: string;
  building?: string;
  landmark?: string;
};

export type CreateShipmentInput = {
  /** ServeOS shipment id. */
  shipmentId: string;
  /**
   * Our reference stored at the courier (`clientReference()`; Bosta
   * `businessReference`, J&T `txlogisticId`), recorded on the pending row
   * BEFORE the call so a booking whose answer is lost can be found again.
   */
  clientReference: string;
  /** Shown on the airway bill and in the courier portal. */
  orderNumber: number;
  receiver: { name: string; phone: string };
  address: ShipmentAddress;
  /** Cash to collect on delivery, a money string ("0.00" for a prepaid order). */
  codAmount: string;
  itemsCount: number;
  description: string;
  notes?: string;
  /** Where the courier should push status changes for this shipment, if it supports per-shipment webhooks. */
  webhook?: { url: string; headerName: string; token: string };
  /** The store, for couriers that need a sender block (J&T). */
  sender?: { name: string; phone: string; address: ShipmentAddress };
};

export type CreatedShipment = {
  courierShipmentId: string;
  trackingNumber: string;
  raw: unknown;
};

/** What identifies a shipment at the courier. */
export type ShipmentRef = { courierShipmentId: string; trackingNumber: string };

export type CourierStatus = {
  /** The courier's own status code or label, verbatim. */
  code: string;
  /** The courier's human text, verbatim, when it gives one. */
  text: string | null;
  milestone: Milestone | null;
  occurredAt: Date;
};

export type TrackResult = CourierStatus & { raw: unknown };

export type CourierEvent = CourierStatus & {
  trackingNumber: string;
  /** Stable per event, so a redelivery is recognised. */
  dedupeKey: string;
  raw: unknown;
};

export type CourierLabel = { contentType: "application/pdf"; bytes: Buffer };

export type WebhookRequest = { headers: Headers; rawBody: string };

export interface CourierProvider {
  readonly code: CourierCode;
  /** Why this courier cannot carry a parcel with this cash-on-delivery amount, or null (checked before booking). */
  refusalFor(codAmount: string): ShipmentRefusedError | null;
  /** The reference we store at the courier for a shipment; must be unique per shipment. */
  clientReference(shipmentId: string, orderNumber: number): string;
  /** The live (not cancelled) booking carrying `reference`, or null when the courier has none. */
  findByReference(reference: string): Promise<ShipmentRef | null>;
  /** One authenticated read; throws CourierAuthError when the courier refuses the credentials. */
  testConnection(): Promise<void>;
  createShipment(input: CreateShipmentInput): Promise<CreatedShipment>;
  getLabel(ref: ShipmentRef): Promise<CourierLabel>;
  cancelShipment(ref: ShipmentRef): Promise<void>;
  track(ref: ShipmentRef): Promise<TrackResult>;
  /** True only when the courier's documented authentication holds for this account. */
  verifyWebhook(req: WebhookRequest): boolean;
  /** Raw events in the body; throws CourierProtocolError on a body it cannot read. */
  parseWebhook(req: WebhookRequest): CourierEvent[];
  /** The body the courier expects back after a successful push. */
  webhookAck(): { contentType: string; body: string };
  /** The public tracking page for a shipment, or null when the courier documents none. */
  trackingUrl(trackingNumber: string): string | null;
}

/** Credentials per courier, as the owner enters them (decrypted only in memory). */
export type FakeCredentials = { apiKey: string };
export type BostaCredentials = { apiKey: string };
export type JntCredentials = { apiAccount: string; privateKey: string; customerCode: string; password: string };
export type CourierCredentials = FakeCredentials | BostaCredentials | JntCredentials;

/** Per-account context every provider needs besides its credentials. */
export type ProviderContext = {
  environment: CourierEnvironment;
  /** Expected webhook token for couriers whose webhook auth is a static header (fake, Bosta). */
  webhookToken: string;
};
