import { describe, it, expect, beforeEach } from "vitest";
import { NextRequest } from "next/server";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getOrder } from "@/server/ordering/service";
import { POST } from "@/app/api/couriers/[courier]/webhook/[endpointKey]/route";
import { GET as worker } from "@/app/api/couriers/worker/route";
import { connectCourier, getCourierAccount } from "./accounts";
import { BOSTA_WEBHOOK_HEADER } from "./bosta";
import { webhookToken } from "./crypto";
import { FakeCourier } from "./fake";
import { jntHeaderDigest } from "./jnt";
import { shipments, shipmentEvents } from "./schema";
import { ingestCourierWebhook, pollStaleShipments } from "./sync";
import { RecordingTransport, json } from "./transport";
import { useCourierKey } from "./test-helpers";
import { shippedOrder } from "./test-orders";

const fakeBody = (tracking: string, status: string, at: string, eventId?: string) => JSON.stringify({ trackingNumber: tracking, status, occurredAt: at, eventId });

describe("courier webhooks", () => {
  beforeEach(() => useCourierKey());

  it("delivers an order end to end through the HTTP route: tenant from the endpoint, token verified", async () => {
    const s = await shippedOrder("wh-route");
    const key = s.account.endpointKey;
    const post = (body: string, token: string) => POST(
      new NextRequest(`http://app.test/api/couriers/fake/webhook/${key}`, { method: "POST", body, headers: { [BOSTA_WEBHOOK_HEADER]: token } }),
      { params: Promise.resolve({ courier: "fake", endpointKey: key }) },
    );
    expect((await post(fakeBody(s.tracking, "picked_up", "2026-12-01T10:00:00Z"), webhookToken(key))).status).toBe(200);
    expect((await post(fakeBody(s.tracking, "delivered", "2026-12-02T10:00:00Z"), webhookToken(key))).status).toBe(200);
    expect((await getOrder(s.tenantId, s.orderId)).status).toBe("delivered");
  });

  it("refuses a wrong or missing token and stores nothing", async () => {
    const s = await shippedOrder("wh-badtoken");
    const key = s.account.endpointKey;
    const body = fakeBody(s.tracking, "delivered", "2026-12-02T10:00:00Z");
    expect((await ingestCourierWebhook("fake", key, new Headers({ [BOSTA_WEBHOOK_HEADER]: "nope" }), body)).status).toBe(401);
    expect((await ingestCourierWebhook("fake", key, new Headers(), body)).status).toBe(401);
    // Another endpoint's valid token does not open this one.
    expect((await ingestCourierWebhook("fake", key, new Headers({ [BOSTA_WEBHOOK_HEADER]: webhookToken("other-endpoint-key-123456") }), body)).status).toBe(401);
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(shipmentEvents))).toEqual([]);
    expect((await getOrder(s.tenantId, s.orderId)).status).toBe("awaiting_pickup");
  });

  it("unknown courier, unknown endpoint, a key used on the wrong courier path, and oversize bodies are refused", async () => {
    const s = await shippedOrder("wh-unknown");
    const key = s.account.endpointKey;
    const h = new Headers({ [BOSTA_WEBHOOK_HEADER]: webhookToken(key) });
    expect((await ingestCourierWebhook("dhl", key, h, "{}")).status).toBe(404);
    expect((await ingestCourierWebhook("fake", "x".repeat(43), h, "{}")).status).toBe(404);
    expect((await ingestCourierWebhook("bosta", key, h, "{}")).status).toBe(404);
    expect((await ingestCourierWebhook("fake", key, h, "x".repeat(300 * 1024))).status).toBe(413);
    expect((await ingestCourierWebhook("fake", key, h, "not json")).status).toBe(400);
  });

  it("cannot reach another tenant's shipment: the tenant is the endpoint's, whatever the body says", async () => {
    const a = await shippedOrder("wh-tenant-a");
    const b = await shippedOrder("wh-tenant-b");
    const keyB = b.account.endpointKey;
    const res = await ingestCourierWebhook("fake", keyB, new Headers({ [BOSTA_WEBHOOK_HEADER]: webhookToken(keyB) }), fakeBody(a.tracking, "delivered", "2026-12-02T10:00:00Z"));
    expect(res).toMatchObject({ status: 200, outcomes: ["unknown_shipment"] });
    expect((await getOrder(a.tenantId, a.orderId)).status).toBe("awaiting_pickup");
  });

  it("is idempotent across redeliveries", async () => {
    const s = await shippedOrder("wh-dupe");
    const key = s.account.endpointKey;
    const h = new Headers({ [BOSTA_WEBHOOK_HEADER]: webhookToken(key) });
    const body = fakeBody(s.tracking, "picked_up", "2026-12-01T10:00:00Z", "evt-1");
    expect((await ingestCourierWebhook("fake", key, h, body)).outcomes).toEqual(["applied"]);
    expect((await ingestCourierWebhook("fake", key, h, body)).outcomes).toEqual(["duplicate"]);
  });

  it("accepts a J&T push only with the account's digest, and answers J&T's documented acknowledgement", async () => {
    const s = await shippedOrder("wh-jnt");
    const privateKey = "a0a1047cce70493c9d5d29704f05d0d9";
    await connectCourier(s.tenantId, { courier: "jnt", environment: "sandbox", fields: {
      apiAccount: "292508153084379141", privateKey, customerCode: "J0086024138", password: "KO6w29g2",
      senderName: "Nile Threads", senderPhone: "01000000000", senderGovernorate: "Cairo", senderCity: "Nasr City", senderStreet: "1 Abbas El Akkad",
    } }, undefined, { transport: new RecordingTransport().reply(json(200, { code: "1", data: [] })) });
    const jnt = await getCourierAccount(s.tenantId, "jnt");
    await withTenant(s.tenantId, (tx) => tx.update(shipments).set({ courier: "jnt", courierAccountId: jnt.id, trackingNumber: "UEG000000191681" }));
    const biz = JSON.stringify({ billCode: "UEG000000191681", details: [{ scanTime: "2026-12-02 10:00:00", scanType: "Signing scan" }] });
    const body = new URLSearchParams({ bizContent: biz }).toString();
    const bad = await ingestCourierWebhook("jnt", jnt.endpointKey, new Headers({ apiAccount: "292508153084379141", digest: jntHeaderDigest(biz, "wrong") }), body);
    expect(bad.status).toBe(401);
    const ok = await ingestCourierWebhook("jnt", jnt.endpointKey, new Headers({ apiAccount: "292508153084379141", digest: jntHeaderDigest(biz, privateKey) }), body);
    expect(ok).toMatchObject({ status: 200, body: JSON.stringify({ code: "1", msg: "success", data: "SUCCESS" }), outcomes: ["applied"] });
    expect((await getOrder(s.tenantId, s.orderId)).status).toBe("delivered");
  });
});

describe("polling fallback", () => {
  beforeEach(() => useCourierKey());

  it("asks the courier about quiet shipments, applies the answer, and does not ask again until they go quiet again", async () => {
    const s = await shippedOrder("poll-basic");
    FakeCourier.statuses.set(s.tracking, { code: "out_for_delivery", at: new Date("2026-12-02T08:00:00Z") });
    const now = new Date();
    expect(await pollStaleShipments({ now })).toEqual({ polled: 1, applied: 1, failed: 0 });
    expect((await getOrder(s.tenantId, s.orderId)).status).toBe("in_delivery");
    expect(await pollStaleShipments({ now })).toEqual({ polled: 0, applied: 0, failed: 0 });

    FakeCourier.statuses.set(s.tracking, { code: "delivered", at: new Date("2026-12-02T12:00:00Z") });
    const later = new Date(now.getTime() + 3 * 60 * 60 * 1000);
    expect(await pollStaleShipments({ now: later })).toMatchObject({ polled: 1, applied: 1 });
    expect((await getOrder(s.tenantId, s.orderId)).status).toBe("delivered");
    // Terminal shipments are never polled.
    expect(await pollStaleShipments({ now: new Date(later.getTime() + 3 * 60 * 60 * 1000) })).toMatchObject({ polled: 0 });
  });

  it("an unchanged status is stored once however often it is polled", async () => {
    const s = await shippedOrder("poll-once");
    const t0 = Date.now();
    for (let i = 0; i < 3; i++) await pollStaleShipments({ now: new Date(t0 + i * 3 * 60 * 60 * 1000) });
    const rows = await withTenant(s.tenantId, (tx) => tx.select().from(shipmentEvents).where(eq(shipmentEvents.source, "poll")));
    expect(rows).toHaveLength(1);
  });

  it("one failing courier does not stop the run", async () => {
    const a = await shippedOrder("poll-fail-a");
    const b = await shippedOrder("poll-fail-b");
    // a's account is pointed at Bosta with a transport that fails.
    await connectCourier(a.tenantId, { courier: "bosta", fields: { apiKey: "bosta-key-0001" } }, undefined, { transport: new RecordingTransport().reply(json(200, {})) });
    const bostaAcct = await getCourierAccount(a.tenantId, "bosta");
    await withTenant(a.tenantId, (tx) => tx.update(shipments).set({ courier: "bosta", courierAccountId: bostaAcct.id }));
    FakeCourier.statuses.set(b.tracking, { code: "picked_up", at: new Date("2026-12-02T08:00:00Z") });
    const res = await pollStaleShipments({}, { transport: new RecordingTransport().reply(json(500, {})) });
    expect(res).toMatchObject({ polled: 2, failed: 1, applied: 1 });
    expect((await getOrder(b.tenantId, b.orderId)).status).toBe("in_delivery");
  });

  it("the worker route is CRON_SECRET-gated", async () => {
    process.env.CRON_SECRET = "cron-test-secret";
    expect((await worker(new NextRequest("http://app.test/api/couriers/worker"))).status).toBe(401);
    const ok = await worker(new NextRequest("http://app.test/api/couriers/worker", { headers: { authorization: "Bearer cron-test-secret" } }));
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ polled: 0, applied: 0, failed: 0 });
  });
});
