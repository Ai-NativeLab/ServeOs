import { tokensEqual } from "./crypto";
import { CourierAuthError, CourierProtocolError, type ShipmentRefusedError } from "./errors";
import { BOSTA_WEBHOOK_HEADER } from "./bosta";
import {
  MILESTONES, type CourierEvent, type CourierLabel, type CourierProvider, type CreateShipmentInput, type CreatedShipment,
  type FakeCredentials, type Milestone, type ProviderContext, type ShipmentRef, type TrackResult, type WebhookRequest,
} from "./types";

/**
 * The in-process courier for tests, local development and Playwright. It talks
 * to nothing. Its statuses ARE the milestone names, plus anything else, which
 * it reports raw (milestone null) — so the "unknown status" path is testable.
 * Webhooks are authenticated exactly like Bosta's: our token in a header.
 *
 * `FakeCourier.statuses` is a process-wide script for `track()`: set a status
 * for a tracking number and the next poll reports it.
 */
export class FakeCourier implements CourierProvider {
  readonly code = "fake" as const;
  static readonly statuses = new Map<string, { code: string; at: Date }>();
  static readonly cancelled = new Set<string>();
  /** Every shipment the fake accepted, for assertions. */
  static readonly created: CreateShipmentInput[] = [];

  constructor(private readonly creds: FakeCredentials, private readonly ctx: ProviderContext) {}

  static reset(): void {
    FakeCourier.statuses.clear();
    FakeCourier.cancelled.clear();
    FakeCourier.created.length = 0;
  }

  refusalFor(_codAmount: string): ShipmentRefusedError | null {
    return null;
  }

  clientReference(shipmentId: string, orderNumber: number): string {
    return `ServeOS-${orderNumber}-${shipmentId}`;
  }

  /** A booking the fake accepted under this reference and that was not cancelled since. */
  async findByReference(reference: string): Promise<ShipmentRef | null> {
    const input = FakeCourier.created.find((c) => c.clientReference === reference);
    if (!input) return null;
    const ref = fakeRef(input.shipmentId);
    return FakeCourier.cancelled.has(ref.trackingNumber) ? null : ref;
  }

  /** An API key of "invalid" is refused, so the settings "Test" button can be exercised. */
  async testConnection(): Promise<void> {
    if (this.creds.apiKey === "invalid") throw new CourierAuthError("Fake courier");
  }

  async createShipment(input: CreateShipmentInput): Promise<CreatedShipment> {
    await this.testConnection();
    FakeCourier.created.push(input);
    const ref = fakeRef(input.shipmentId);
    return { ...ref, raw: { trackingNumber: ref.trackingNumber } };
  }

  async getLabel(ref: ShipmentRef): Promise<CourierLabel> {
    return { contentType: "application/pdf", bytes: minimalPdf(`Fake courier label ${ref.trackingNumber}`) };
  }

  async cancelShipment(ref: ShipmentRef): Promise<void> {
    FakeCourier.cancelled.add(ref.trackingNumber);
  }

  async track(ref: ShipmentRef): Promise<TrackResult> {
    const s = FakeCourier.statuses.get(ref.trackingNumber) ?? { code: "awaiting_pickup", at: new Date(0) };
    return { code: s.code, text: null, milestone: fakeMilestone(s.code), occurredAt: s.at, raw: { trackingNumber: ref.trackingNumber, status: s.code } };
  }

  verifyWebhook(req: WebhookRequest): boolean {
    return tokensEqual(this.ctx.webhookToken, req.headers.get(BOSTA_WEBHOOK_HEADER));
  }

  /** Body: `{ trackingNumber, status, occurredAt?, eventId? }` or a list of them. */
  parseWebhook(req: WebhookRequest): CourierEvent[] {
    let body: unknown;
    try {
      body = JSON.parse(req.rawBody);
    } catch {
      throw new CourierProtocolError("Fake courier", "body is not JSON");
    }
    const items = (Array.isArray(body) ? body : [body]) as Record<string, unknown>[];
    return items.map((e) => {
      if (typeof e?.trackingNumber !== "string" || typeof e.status !== "string") throw new CourierProtocolError("Fake courier", "trackingNumber and status are required");
      const at = typeof e.occurredAt === "string" ? new Date(e.occurredAt) : new Date();
      const occurredAt = Number.isNaN(at.getTime()) ? new Date() : at;
      return {
        trackingNumber: e.trackingNumber, code: e.status, text: null, milestone: fakeMilestone(e.status), occurredAt,
        dedupeKey: typeof e.eventId === "string" ? e.eventId : `${e.trackingNumber}:${e.status}:${occurredAt.toISOString()}`,
        raw: e,
      };
    });
  }

  webhookAck() {
    return { contentType: "application/json", body: JSON.stringify({ ok: true }) };
  }

  trackingUrl(trackingNumber: string): string | null {
    return `https://courier.example/track/${encodeURIComponent(trackingNumber)}`;
  }
}

function fakeRef(shipmentId: string): ShipmentRef {
  return { courierShipmentId: `fake_${shipmentId}`, trackingNumber: `FAKE${shipmentId.replace(/-/g, "").slice(0, 10).toUpperCase()}` };
}

export function fakeMilestone(code: string): Milestone | null {
  return (MILESTONES as readonly string[]).includes(code) ? (code as Milestone) : null;
}

/** A valid one-page PDF with a line of text; enough for a browser to open. */
export function minimalPdf(text: string): Buffer {
  const safe = text.replace(/[()\\]/g, "");
  const stream = `BT /F1 18 Tf 40 760 Td (${safe}) Tj ET`;
  const objs = [
    "<< /Type /Catalog /Pages 2 0 R >>",
    "<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
    "<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>",
    `<< /Length ${stream.length} >>\nstream\n${stream}\nendstream`,
    "<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
  ];
  let out = "%PDF-1.4\n";
  const offsets: number[] = [];
  objs.forEach((o, i) => {
    offsets.push(out.length);
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = out.length;
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, "0")} 00000 n \n`).join("")}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, "latin1");
}
