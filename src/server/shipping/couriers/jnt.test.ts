import { describe, it, expect } from "vitest";
import { JntCourier, jntBusinessDigest, jntHeaderDigest, jntMilestone, jntPasswordCipher, parseJntTime, type JntAccountSettings } from "./jnt";
import { RecordingTransport, json } from "./transport";
import { CourierAuthError, CourierRequestError, CourierTrackingNotReadyError } from "./errors";
import type { CreateShipmentInput, JntCredentials } from "./types";

// The sandbox values printed in J&T Egypt's own docs (#/apiDoc/index, #/helpCenter).
const creds: JntCredentials = { apiAccount: "292508153084379141", privateKey: "a0a1047cce70493c9d5d29704f05d0d9", customerCode: "J0086024138", password: "KO6w29g2" };
const settings: JntAccountSettings = {
  sender: { name: "Nile Threads", phone: "01000000000", address: { governorate: "القاهرة", city: "Nasr City", street: "1 Abbas El Akkad" } },
  defaultWeightKg: 0.5,
};
const ctx = { environment: "sandbox" as const, webhookToken: "unused" };
const jnt = (t: RecordingTransport) => new JntCourier(creds, ctx, t, settings);
const input: CreateShipmentInput = {
  shipmentId: "6f1c-ship", clientReference: "6f1c-ship", orderNumber: 7, receiver: { name: "Mona", phone: "01012345678" },
  address: { governorate: "الجيزة", city: "Dokki", street: "12 Tahrir St" }, codAmount: "320.00", itemsCount: 1, description: "Scarf",
};
const bizOf = (body: string) => JSON.parse(new URLSearchParams(body).get("bizContent")!);

describe("J&T signing (#/apiDoc/index)", () => {
  it("reproduces the documentation's own password cipher example", () => {
    // Doc: customer J0086024138, password KO6w29g2 → 4AF43B0704D20349725BF0BBB64051BB.
    expect(jntPasswordCipher("KO6w29g2")).toBe("4AF43B0704D20349725BF0BBB64051BB");
  });
  it("digests are base64 of the raw MD5 bytes (24 chars), not hex", () => {
    expect(jntHeaderDigest("{}", creds.privateKey)).toMatch(/^[A-Za-z0-9+/]{22}==$/);
    expect(jntBusinessDigest(creds)).toMatch(/^[A-Za-z0-9+/]{22}==$/);
  });
});

describe("jntMilestone", () => {
  it("maps the documented scan types and the Egypt sample's English strings", () => {
    expect(jntMilestone("快件揽收")).toBe("picked_up");
    expect(jntMilestone("Pickup scan")).toBe("picked_up");
    expect(jntMilestone("到件扫描")).toBe("in_transit");
    expect(jntMilestone("Station arrival")).toBe("in_transit");
    expect(jntMilestone("Delivery scan")).toBe("out_for_delivery");
    expect(jntMilestone("快件签收")).toBe("delivered");
    expect(jntMilestone("Signing scan")).toBe("delivered");
    expect(jntMilestone("问题件扫描")).toBe("delivery_failed");
    expect(jntMilestone("退件扫描")).toBe("returning");
    expect(jntMilestone("退件签收")).toBe("returned");
    expect(jntMilestone("已调派业务员")).toBe("awaiting_pickup");
    expect(jntMilestone("已取消")).toBe("cancelled");
  });
  it("leaves anything else raw", () => {
    for (const s of ["转寄扫描", "留仓件入仓", "Problem scan", "", null]) expect(jntMilestone(s)).toBeNull();
  });
  it("reads J&T wall-clock times as Cairo time", () => {
    // 2026-01-15 is winter: Cairo is UTC+2.
    expect(parseJntTime("2026-01-15 12:00:00").toISOString()).toBe("2026-01-15T10:00:00.000Z");
  });
});

describe("JntCourier over a recording transport", () => {
  it("signs a form-encoded addOrder with COD in itemsValue and returns the billCode", async () => {
    const t = new RecordingTransport().reply(json(200, { code: "1", msg: "success", data: { txlogisticId: "6f1c-ship", billCode: "UEG000000191681" } }));
    const created = await jnt(t).createShipment(input);
    expect(created).toMatchObject({ trackingNumber: "UEG000000191681", courierShipmentId: "6f1c-ship" });
    const req = t.requests[0];
    expect(req.url).toBe("https://demoopenapi.jtjms-eg.com/webopenplatformapi/api/order/addOrder");
    expect(req.headers["Content-Type"]).toBe("application/x-www-form-urlencoded");
    const bizContent = new URLSearchParams(req.body!).get("bizContent")!;
    expect(req.headers.digest).toBe(jntHeaderDigest(bizContent, creds.privateKey));
    expect(req.headers.apiAccount).toBe(creds.apiAccount);
    expect(Number(req.headers.timestamp)).toBeGreaterThan(0);
    expect(JSON.parse(bizContent)).toMatchObject({
      customerCode: "J0086024138", digest: jntBusinessDigest(creds), txlogisticId: "6f1c-ship",
      expressType: "EZ", deliveryType: "04", totalQuantity: 1, operateType: 1, weight: 0.5,
      itemsValue: "320.00", priceCurrency: "EGP",
      receiver: { name: "Mona", mobile: "01012345678", countryCode: "EGY", prov: "الجيزة", city: "Dokki", street: "12 Tahrir St" },
      sender: { name: "Nile Threads", prov: "القاهرة" },
    });
    expect(req.body).not.toContain(creds.password);
    expect(req.body).not.toContain(creds.privateKey);
  });

  it("maps the documented signature error to CourierAuthError and other codes to a request error", async () => {
    await expect(jnt(new RecordingTransport().reply(json(200, { code: "145003031", msg: "signature failed" }))).testConnection()).rejects.toThrow(CourierAuthError);
    const err = await jnt(new RecordingTransport().reply(json(200, { code: "145003060", msg: "illegal area" }))).createShipment(input).catch((e) => e);
    expect(err).toBeInstanceOf(CourierRequestError);
    expect(err.courierCode).toBe("145003060");
    expect(err.message).not.toContain(creds.privateKey);
  });

  it("prints a label from base64EncodeContent and cancels by txlogisticId", async () => {
    const pdf = Buffer.from("%PDF-1.4 x").toString("base64");
    const t = new RecordingTransport().reply(json(200, { code: "1", data: { billCode: "UEG1", base64EncodeContent: pdf } }), json(200, { code: "1", data: {} }));
    const label = await jnt(t).getLabel({ courierShipmentId: "6f1c-ship", trackingNumber: "UEG1" });
    expect(label.bytes.subarray(0, 5).toString()).toBe("%PDF-");
    expect(bizOf(t.requests[0].body!)).toMatchObject({ billCode: "UEG1", printSize: 0, printCod: 1 });
    await jnt(t).cancelShipment({ courierShipmentId: "6f1c-ship", trackingNumber: "UEG1" });
    expect(t.requests[1].url).toMatch(/order\/cancelOrder$/);
    expect(bizOf(t.requests[1].body!)).toMatchObject({ orderType: "2", txlogisticId: "6f1c-ship" });
  });

  it("tracks the latest scan", async () => {
    const t = new RecordingTransport().reply(json(200, { code: "1", data: [{ billCode: "UEG1", details: [
      { scanTime: "2026-01-15 09:00:00", scanType: "Pickup scan" },
      { scanTime: "2026-01-16 11:00:00", scanType: "Delivery scan", desc: "Out with courier" },
      { scanTime: "2026-01-15 20:00:00", scanType: "Station arrival" },
    ] }] }));
    expect(await jnt(t).track({ courierShipmentId: "x", trackingNumber: "UEG1" })).toMatchObject({ code: "Delivery scan", milestone: "out_for_delivery", text: "Out with courier" });
  });

  it("a fresh waybill with no scans yet is 'not ready', not a failure (review item 8)", async () => {
    const t = new RecordingTransport().reply(json(200, { code: "1", data: [{ billCode: "UEG1", details: [] }] }), json(200, { code: "1", data: [] }));
    await expect(jnt(t).track({ courierShipmentId: "x", trackingNumber: "UEG1" })).rejects.toThrow(CourierTrackingNotReadyError);
    await expect(jnt(t).track({ courierShipmentId: "x", trackingNumber: "UEG1" })).rejects.toThrow(CourierTrackingNotReadyError);
  });

  it("finds a booking by our txlogisticId through getOrders (command 1), ignoring a cancelled one (review item 5)", async () => {
    expect(jnt(new RecordingTransport()).clientReference("6f1c-ship", 7)).toBe("6f1c-ship");
    const t = new RecordingTransport().reply(
      json(200, { code: "1", data: [{ txlogisticId: "6f1c-ship", billCode: "UEG9", orderStatus: 100 }] }),
      json(200, { code: "1", data: [{ txlogisticId: "6f1c-ship", billCode: "UEG9", orderStatus: 104 }] }),
      json(200, { code: "1", data: [] }),
    );
    expect(await jnt(t).findByReference("6f1c-ship")).toEqual({ courierShipmentId: "6f1c-ship", trackingNumber: "UEG9" });
    expect(t.requests[0].url).toMatch(/order\/getOrders$/);
    expect(bizOf(t.requests[0].body!)).toMatchObject({ customerCode: creds.customerCode, command: 1, serialNumber: ["6f1c-ship"] });
    expect(await jnt(t).findByReference("6f1c-ship")).toBeNull();
    expect(await jnt(t).findByReference("6f1c-ship")).toBeNull();
  });
});

describe("J&T pushes", () => {
  const trace = JSON.stringify({ billCode: "UEG1", txlogisticId: "6f1c-ship", details: [
    { scanTime: "2026-01-16 11:00:00", scanType: "Signing scan", scanTypeCode: "100" },
  ] });
  const body = new URLSearchParams({ bizContent: trace }).toString();
  const headers = (digest: string, apiAccount = creds.apiAccount) => new Headers({ apiAccount, digest, timestamp: "1" });

  it("verifies the digest with the account's private key and apiAccount", () => {
    const j = jnt(new RecordingTransport());
    expect(j.verifyWebhook({ headers: headers(jntHeaderDigest(trace, creds.privateKey)), rawBody: body })).toBe(true);
    expect(j.verifyWebhook({ headers: headers(jntHeaderDigest(trace, "other-key")), rawBody: body })).toBe(false);
    expect(j.verifyWebhook({ headers: headers(jntHeaderDigest(trace, creds.privateKey), "999"), rawBody: body })).toBe(false);
    expect(j.verifyWebhook({ headers: new Headers(), rawBody: body })).toBe(false);
  });

  it("parses trajectory and order-status pushes", () => {
    const j = jnt(new RecordingTransport());
    expect(j.parseWebhook({ headers: new Headers(), rawBody: body })).toEqual([expect.objectContaining({ trackingNumber: "UEG1", milestone: "delivered", code: "Signing scan" })]);
    const orderPush = new URLSearchParams({ bizContent: JSON.stringify({ billCode: "UEG1", txlogisticId: "x", scanType: "已取件", time: "2026-01-15 09:00:00" }) }).toString();
    expect(j.parseWebhook({ headers: new Headers(), rawBody: orderPush })[0]).toMatchObject({ milestone: "picked_up", code: "已取件" });
    expect(j.webhookAck().body).toBe(JSON.stringify({ code: "1", msg: "success", data: "SUCCESS" }));
  });
});
