import { describe, it, expect } from "vitest";
import { BostaCourier, bostaMilestone, BOSTA_WEBHOOK_HEADER } from "./bosta";
import { RecordingTransport, json } from "./transport";
import { CourierAddressUnsupportedError, CourierAuthError, CourierLabelUnavailableError, CourierRequestError, ShipmentRefusedError } from "./errors";
import type { CreateShipmentInput } from "./types";

const API_KEY = "bosta_key_SECRET_9f8e";
const ctx = { environment: "production" as const, webhookToken: "tok_abc" };
const cities = json(200, { success: true, data: { list: [
  { _id: "FceDyHXwpSYYF9zGW", name: "Cairo", nameAr: "القاهرة" },
  { _id: "GizaId", name: "Giza", nameAr: "الجيزة" },
] } });
const input: CreateShipmentInput = {
  shipmentId: "s-1", clientReference: "ServeOS-42-s-1", orderNumber: 42,
  receiver: { name: "Ahmed Ali Hassan", phone: "01012345678" },
  address: { governorate: "الجيزه", city: "Dokki", street: "12 Tahrir St", building: "Floor 3", landmark: "Next to the bank" },
  codAmount: "457.50", itemsCount: 2, description: "2× Linen shirt",
  webhook: { url: "https://app.example/api/couriers/bosta/webhook/ep1", headerName: BOSTA_WEBHOOK_HEADER, token: "tok_abc" },
};

function bosta(t: RecordingTransport, environment: "production" | "sandbox" = "production") {
  return new BostaCourier({ apiKey: API_KEY }, { ...ctx, environment }, t);
}

describe("bostaMilestone (docs.bosta.co webhook state list)", () => {
  it("maps every documented forward state it understands", () => {
    expect([10, 11, 20].map((s) => bostaMilestone(s, "SEND"))).toEqual(["awaiting_pickup", "awaiting_pickup", "awaiting_pickup"]);
    expect(bostaMilestone(21, "SEND")).toBe("picked_up");
    expect(bostaMilestone(24, "SEND")).toBe("in_transit");
    expect(bostaMilestone(30, "SEND")).toBe("in_transit");
    expect(bostaMilestone(41, "SEND")).toBe("out_for_delivery");
    expect(bostaMilestone(45, "SEND")).toBe("delivered");
    expect(bostaMilestone(46, "SEND")).toBe("returned");
    expect(bostaMilestone(47, "SEND")).toBe("delivery_failed");
    expect(bostaMilestone(48, "SEND")).toBe("cancelled");
    expect(bostaMilestone(49, "SEND")).toBe("cancelled");
  });
  it("reads a return-to-origin as returning until 'Returned to business'", () => {
    expect(bostaMilestone(41, "RTO")).toBe("returning");
    expect(bostaMilestone(24, "RTO")).toBe("returning");
    expect(bostaMilestone(46, "RTO")).toBe("returned");
  });
  it("never guesses: unclear or unknown states and other delivery types are null", () => {
    for (const s of [22, 23, 25, 40, 60, 100, 101, 102, 103, 104, 105, 999]) expect(bostaMilestone(s, "SEND"), String(s)).toBeNull();
    expect(bostaMilestone(45, "EXCHANGE")).toBeNull();
    expect(bostaMilestone(45, "RTO")).toBeNull();
  });
});

describe("BostaCourier over a recording transport", () => {
  it("creates a type-10 delivery with the COD in EGP, the raw API key, the city id and our webhook header", async () => {
    const t = new RecordingTransport().reply(cities, json(200, { success: true, data: { _id: "Lx9vy", trackingNumber: 5108002, state: { code: 10 } } }));
    const created = await bosta(t).createShipment(input);
    expect(created).toMatchObject({ courierShipmentId: "Lx9vy", trackingNumber: "5108002" });

    const [citiesReq, createReq] = t.requests;
    expect(citiesReq.url).toBe("https://app.bosta.co/api/v2/cities?countryId=60e4482c7cb7d4bc4849c4d5");
    expect(createReq.method).toBe("POST");
    expect(createReq.url).toBe("https://app.bosta.co/api/v2/deliveries?apiVersion=1");
    expect(createReq.headers.Authorization).toBe(API_KEY); // no "Bearer"
    const body = JSON.parse(createReq.body!);
    expect(body).toMatchObject({
      type: 10, cod: 457.5, businessReference: "ServeOS-42-s-1",
      dropOffAddress: { city: "Giza", cityId: "GizaId", districtName: "Dokki", firstLine: "12 Tahrir St", secondLine: "Floor 3" },
      receiver: { firstName: "Ahmed", lastName: "Ali Hassan", phone: "01012345678" },
      webhookUrl: input.webhook!.url,
      webhookCustomHeaders: { [BOSTA_WEBHOOK_HEADER]: "tok_abc" },
    });
    expect(body.notes).toContain("Next to the bank");
  });

  // Review item 2: api.yaml's `type` says "deliver (10): COD must be positive",
  // and no documented way to ship a prepaid order was found (U6). The old
  // assumption (send cod 0) is refused before anything is booked.
  it("refuses a prepaid order (cod 0) before calling Bosta: COD must be positive for type 10", async () => {
    const t = new RecordingTransport();
    const err = await bosta(t).createShipment({ ...input, codAmount: "0.00" }).catch((e) => e);
    expect(err).toBeInstanceOf(ShipmentRefusedError);
    expect(err.reason).toBe("prepaid_unsupported");
    expect(t.requests).toHaveLength(0);
    expect(bosta(t).refusalFor("0.00")?.reason).toBe("prepaid_unsupported");
  });

  it("refuses a COD above Bosta's documented 30,000 EGP limit up front (review item 11)", async () => {
    const t = new RecordingTransport();
    const b = bosta(t);
    expect(b.refusalFor("30000.00")).toBeNull();
    expect(b.refusalFor("30000.01")?.reason).toBe("cod_limit");
    await expect(b.createShipment({ ...input, codAmount: "30000.50" })).rejects.toMatchObject({ reason: "cod_limit" });
    expect(t.requests).toHaveLength(0);
  });

  it("uses a business reference unique to the shipment, so a lost booking can be found again (review item 5)", async () => {
    const b = bosta(new RecordingTransport());
    expect(b.clientReference("s-1", 42)).toBe("ServeOS-42-s-1");
    const t = new RecordingTransport().reply(json(200, { success: true, data: { _id: "d1", trackingNumber: 777, businessReference: "ServeOS-42-s-1", state: { code: 10 } } }));
    expect(await bosta(t).findByReference("ServeOS-42-s-1")).toEqual({ courierShipmentId: "d1", trackingNumber: "777" });
    expect(t.requests[0]).toMatchObject({ method: "POST", url: "https://app.bosta.co/api/v2/deliveries/search" });
    expect(JSON.parse(t.requests[0].body!)).toEqual({ businessReference: "ServeOS-42-s-1" });
    // A list answer, another reference, or an already terminated delivery is not ours to cancel.
    const t2 = new RecordingTransport().reply(
      json(200, { data: { deliveries: [{ _id: "x", trackingNumber: "1", businessReference: "ServeOS-42-other" }] } }),
      json(200, { data: [{ _id: "y", trackingNumber: "2", businessReference: "ServeOS-42-s-1", state: { code: 48 } }] }),
      json(200, { data: [{ _id: "z", trackingNumber: "3", businessReference: "ServeOS-42-s-1", state: { code: 10 } }] }),
    );
    expect(await bosta(t2).findByReference("ServeOS-42-s-1")).toBeNull();
    expect(await bosta(t2).findByReference("ServeOS-42-s-1")).toBeNull();
    expect(await bosta(t2).findByReference("ServeOS-42-s-1")).toEqual({ courierShipmentId: "z", trackingNumber: "3" });
  });

  it("pads a short street so firstLine meets the documented 5-character minimum", async () => {
    const t = new RecordingTransport().reply(cities, json(200, { data: { _id: "a", trackingNumber: "1" } }));
    await bosta(t).createShipment({ ...input, address: { ...input.address, street: "St 9" } });
    expect(JSON.parse(t.requests[1].body!).dropOffAddress.firstLine).toBe("St 9, Dokki");
  });

  it("refuses a governorate Bosta does not list, before creating anything", async () => {
    const t = new RecordingTransport().reply(cities);
    await expect(bosta(t).createShipment({ ...input, address: { ...input.address, governorate: "Atlantis" } }))
      .rejects.toThrow(CourierAddressUnsupportedError);
    expect(t.requests).toHaveLength(1);
  });

  it("maps 401 to CourierAuthError and a 400 to a request error without leaking the key", async () => {
    await expect(bosta(new RecordingTransport().reply(json(401, {}))).testConnection()).rejects.toThrow(CourierAuthError);
    const t = new RecordingTransport().reply(cities, json(400, { success: false, message: "Invalid phone" }));
    const err = await bosta(t).createShipment(input).catch((e) => e);
    expect(err).toBeInstanceOf(CourierRequestError);
    expect(err.message).toContain("Invalid phone");
    expect(err.message).not.toContain(API_KEY);
    expect(JSON.stringify(err)).not.toContain(API_KEY);
  });

  it("uses the staging host for a sandbox account", async () => {
    const t = new RecordingTransport().reply(json(200, { data: [] }));
    await bosta(t, "sandbox").testConnection();
    expect(t.requests[0].url).toBe("https://stg-app.bosta.co/api/v2/pickup-locations");
  });

  it("gets an A6 label as PDF bytes from a JSON or bare base64 body, and refuses anything else", async () => {
    const pdf = Buffer.from("%PDF-1.4 fake").toString("base64");
    const t = new RecordingTransport().reply(json(200, { success: true, data: pdf }), { status: 200, body: pdf }, json(200, { success: true }));
    const label = await bosta(t).getLabel({ courierShipmentId: "a", trackingNumber: "5108002" });
    expect(label.bytes.subarray(0, 5).toString()).toBe("%PDF-");
    expect(JSON.parse(t.requests[0].body!)).toEqual({ trackingNumbers: "5108002", requestedAwbType: "A6", lang: "ar" });
    expect(t.requests[0].url).toBe("https://app.bosta.co/api/v2/deliveries/mass-awb");
    await expect(bosta(t).getLabel({ courierShipmentId: "a", trackingNumber: "1" })).resolves.toBeTruthy();
    await expect(bosta(t).getLabel({ courierShipmentId: "a", trackingNumber: "1" })).rejects.toThrow(CourierLabelUnavailableError);
  });

  it("cancels by terminating with the tracking number", async () => {
    const t = new RecordingTransport().reply(json(200, { success: true }));
    await bosta(t).cancelShipment({ courierShipmentId: "a", trackingNumber: "5108002" });
    expect(t.requests[0]).toMatchObject({ method: "DELETE", url: "https://app.bosta.co/api/v2/deliveries/business/5108002/terminate" });
  });

  it("tracks: the raw code and text are kept beside the milestone", async () => {
    const t = new RecordingTransport().reply(json(200, { data: { state: { code: 41, value: "Picked up" }, type: { value: "SEND" } } }));
    const r = await bosta(t).track({ courierShipmentId: "a", trackingNumber: "5108002" });
    expect(r).toMatchObject({ code: "41", text: "Picked up", milestone: "out_for_delivery" });
  });
});

describe("Bosta webhooks", () => {
  const body = JSON.stringify({ _id: "Lx9vy", trackingNumber: "5108002", state: 45, type: "SEND", timeStamp: 1765000000000, cod: 457.5 });
  const req = (headers: Record<string, string>) => ({ headers: new Headers(headers), rawBody: body });

  it("verifies only our registered header token", () => {
    const b = bosta(new RecordingTransport());
    expect(b.verifyWebhook(req({ [BOSTA_WEBHOOK_HEADER]: "tok_abc" }))).toBe(true);
    expect(b.verifyWebhook(req({ [BOSTA_WEBHOOK_HEADER]: "tok_abd" }))).toBe(false);
    expect(b.verifyWebhook(req({}))).toBe(false);
  });

  it("parses the documented payload into one event with a stable dedupe key", () => {
    const b = bosta(new RecordingTransport());
    const [e] = b.parseWebhook(req({}));
    expect(e).toMatchObject({ trackingNumber: "5108002", code: "45", milestone: "delivered" });
    expect(e.occurredAt.getTime()).toBe(1765000000000);
    expect(b.parseWebhook(req({}))[0].dedupeKey).toBe(e.dedupeKey);
  });

  it("reads timeStamp as milliseconds (Bosta's sample: 1689252908261) and seconds by magnitude, never 1970 or the far future (review item 2)", () => {
    const b = bosta(new RecordingTransport());
    const at = (timeStamp: unknown) => b.parseWebhook({ headers: new Headers(), rawBody: JSON.stringify({ trackingNumber: "1", state: 45, type: "SEND", timeStamp }) })[0].occurredAt;
    const ms = Date.now() - 3_600_000;
    expect(at(ms).getTime()).toBe(ms);
    const secs = Math.floor(ms / 1000);
    expect(at(secs).getTime()).toBe(secs * 1000);
    const before = Date.now();
    expect(at(1).getFullYear()).toBeGreaterThan(2020);
    expect(at(4_102_444_800_000).getTime()).toBeLessThanOrEqual(Date.now() + 10 * 60_000); // 2100
    expect(at("nonsense").getTime()).toBeGreaterThanOrEqual(before);
  });

  it("keeps an unknown state raw", () => {
    const [e] = bosta(new RecordingTransport()).parseWebhook({ headers: new Headers(), rawBody: JSON.stringify({ trackingNumber: "1", state: 103, type: "SEND", timeStamp: 1 }) });
    expect(e).toMatchObject({ code: "103", milestone: null });
  });
});
