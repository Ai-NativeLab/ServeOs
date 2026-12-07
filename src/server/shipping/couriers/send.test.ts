import { describe, it, expect, beforeEach } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { getOrder, placeOrder, transitionStatus } from "@/server/ordering/service";
import { orders } from "@/server/ordering/schema";
import { onHand } from "@/server/inventory/service";
import { connectCourier } from "./accounts";
import { FakeCourier } from "./fake";
import { BOSTA_WEBHOOK_HEADER } from "./bosta";
import { CourierNotConnectedError, ShipmentRefusedError } from "./errors";
import { shipments } from "./schema";
import {
  sendToCourier, sendManyToCourier, cancelShipmentAndOrder, getShipmentLabel, listSendableOrders, codAmountFor, BULK_SEND_LIMIT,
} from "./send";
import { json } from "./transport";
import { useCourierKey } from "./test-helpers";
import { shopperAddress, storeWithShippedOrder } from "./test-orders";
import type { CourierTransport, TransportRequest } from "./types";

const audit = (userId: string) => ({ actorUserId: userId, actorType: "user" as const, fingerprint: emptyFingerprint(), roleKey: "owner" });

async function confirmed(slug: string, opts: { stock?: number; quantity?: number } = {}) {
  const s = await storeWithShippedOrder(slug, opts);
  await transitionStatus(s.tenantId, s.orderId, "confirmed", s.ownerId);
  return s;
}

async function anotherOrder(s: Awaited<ReturnType<typeof confirmed>>) {
  const res = await placeOrder(s.tenantId, {
    branchId: s.branch.id, fulfillmentType: "shipping", customerName: "Sara", customerPhone: "01098765432",
    shippingZoneId: s.zone.id, shippingAddress: shopperAddress, lines: [{ productId: s.shirt.id, quantity: 1, selectedOptionIds: [] }],
  });
  return res.orderId;
}

describe("sendToCourier", () => {
  beforeEach(() => useCourierKey());

  it("books the parcel with the order's server total as COD and our webhook token, records the shipment and moves the order", async () => {
    const s = await confirmed("send-one");
    const order = await getOrder(s.tenantId, s.orderId);
    const sent = await sendToCourier(s.tenantId, s.orderId, "fake", audit(s.ownerId));

    expect(FakeCourier.created).toHaveLength(1);
    const booked = FakeCourier.created[0];
    expect(booked.codAmount).toBe(Number(order.total).toFixed(2));
    expect(booked.receiver).toEqual({ name: "Ahmed Ali", phone: order.customerPhone });
    expect(booked.address).toMatchObject(shopperAddress);
    expect(booked.description).toBe("1× Linen shirt");
    expect(booked.webhook).toMatchObject({ headerName: BOSTA_WEBHOOK_HEADER });
    expect(booked.webhook!.url).toMatch(/\/api\/couriers\/fake\/webhook\/[A-Za-z0-9_-]{43}$/);

    const after = await getOrder(s.tenantId, s.orderId);
    expect(after.status).toBe("awaiting_pickup");
    expect(after.events.at(-1)).toMatchObject({ fromStatus: "confirmed", toStatus: "awaiting_pickup", changedByUserId: s.ownerId });
    const [ship] = await withTenant(s.tenantId, (tx) => tx.select().from(shipments));
    expect(ship).toMatchObject({ trackingNumber: sent.trackingNumber, codAmount: Number(order.total).toFixed(2), state: "active", milestone: "awaiting_pickup", courier: "fake" });
    expect(ship.trackingUrl).toContain(sent.trackingNumber);

    const [evt] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "shipment.created")));
    expect(evt.metadata).toMatchObject({ courier: "fake", trackingNumber: sent.trackingNumber, after: "awaiting_pickup" });
  });

  it("does not let our own clock outrank the courier's: the first courier event applies even if stamped before the send", async () => {
    const { applyCourierEvent } = await import("./progress");
    const s = await confirmed("send-skew");
    const sent = await sendToCourier(s.tenantId, s.orderId, "fake");
    const before = new Date(Date.now() - 60_000); // courier clock a minute behind ours
    const r = await applyCourierEvent(s.tenantId, "fake", { trackingNumber: sent.trackingNumber, code: "picked_up", text: null, milestone: "picked_up", occurredAt: before, dedupeKey: "skew-1", raw: {} }, "webhook");
    expect(r.outcome).toBe("applied");
    expect((await getOrder(s.tenantId, s.orderId)).status).toBe("in_delivery");
  });

  it("collects nothing for a prepaid order", async () => {
    const s = await confirmed("send-prepaid");
    await withTenant(s.tenantId, (tx) => tx.update(orders).set({ paymentStatus: "paid" }).where(eq(orders.id, s.orderId)));
    await sendToCourier(s.tenantId, s.orderId, "fake");
    expect(FakeCourier.created[0].codAmount).toBe("0.00");
    expect(codAmountFor({ paymentStatus: "unpaid", total: "457.5" })).toBe("457.50");
  });

  it("refuses: a pending order, an unverified payment, an order already sent, and a courier that is not connected — before booking anything", async () => {
    const s = await storeWithShippedOrder("send-refuse");
    await expect(sendToCourier(s.tenantId, s.orderId, "fake")).rejects.toMatchObject({ reason: "not_sendable" });
    await transitionStatus(s.tenantId, s.orderId, "confirmed", s.ownerId);
    await withTenant(s.tenantId, (tx) => tx.update(orders).set({ paymentStatus: "pending_verification" }).where(eq(orders.id, s.orderId)));
    await expect(sendToCourier(s.tenantId, s.orderId, "fake")).rejects.toMatchObject({ reason: "payment_unverified" });
    await withTenant(s.tenantId, (tx) => tx.update(orders).set({ paymentStatus: "unpaid" }).where(eq(orders.id, s.orderId)));
    await expect(sendToCourier(s.tenantId, s.orderId, "bosta")).rejects.toThrow(CourierNotConnectedError);
    await sendToCourier(s.tenantId, s.orderId, "fake");
    await expect(sendToCourier(s.tenantId, s.orderId, "fake")).rejects.toThrow(ShipmentRefusedError);
    expect(FakeCourier.created).toHaveLength(1);
  });

  it("cancels the courier booking when the order changed while the courier was being called", async () => {
    const s = await storeWithShippedOrder("send-race");
    await transitionStatus(s.tenantId, s.orderId, "confirmed", s.ownerId);
    await connectCourier(s.tenantId, { courier: "bosta", fields: { apiKey: "bosta-key-0001" } }, undefined, { transport: { request: async () => json(200, {}) } });
    const calls: TransportRequest[] = [];
    const transport: CourierTransport = {
      async request(req) {
        calls.push(req);
        if (req.url.includes("/cities")) return json(200, { data: { list: [{ _id: "g", name: "Giza" }] } });
        if (req.url.includes("/deliveries?apiVersion=1")) {
          // A colleague cancels the order while Bosta is booking it.
          await transitionStatus(s.tenantId, s.orderId, "cancelled", s.ownerId);
          return json(200, { data: { _id: "b1", trackingNumber: "777" } });
        }
        return json(200, { success: true });
      },
    };
    await expect(sendToCourier(s.tenantId, s.orderId, "bosta", undefined, { transport })).rejects.toThrow(ShipmentRefusedError);
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", url: expect.stringContaining("/deliveries/business/777/terminate") });
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(shipments))).toEqual([]);
  });
});

describe("sendToCourier is recoverable if the function dies mid-booking (review item 5)", () => {
  beforeEach(() => useCourierKey());

  async function withBosta(slug: string) {
    const s = await confirmed(slug);
    await connectCourier(s.tenantId, { courier: "bosta", fields: { apiKey: "bosta-key-0001" } }, undefined, { transport: { request: async () => json(200, {}) } });
    return s;
  }

  it("records a pending shipment carrying the client reference BEFORE calling the courier", async () => {
    const s = await withBosta("send-pending-first");
    let seen: unknown[] = [];
    const transport: CourierTransport = {
      async request(req) {
        if (req.url.includes("/cities")) return json(200, { data: { list: [{ _id: "g", name: "Giza" }] } });
        if (req.url.includes("/deliveries?apiVersion=1")) {
          seen = await withTenant(s.tenantId, (tx) => tx.select().from(shipments));
          return json(200, { data: { _id: "b1", trackingNumber: "777" } });
        }
        throw new Error(`unexpected ${req.url}`);
      },
    };
    const sent = await sendToCourier(s.tenantId, s.orderId, "bosta", undefined, { transport });
    expect(seen).toEqual([expect.objectContaining({ id: sent.shipmentId, state: "pending", trackingNumber: null, clientReference: expect.stringMatching(/^ServeOS-\d+-/) })]);
    const [row] = await withTenant(s.tenantId, (tx) => tx.select().from(shipments));
    expect(row).toMatchObject({ id: sent.shipmentId, state: "active", trackingNumber: "777" });
  });

  it("a booking whose answer was lost stays pending, blocks a second send, and the worker finds it by reference and cancels it at the courier", async () => {
    const s = await withBosta("send-lost-answer");
    const booked: string[] = [];
    const lost: CourierTransport = {
      async request(req) {
        if (req.url.includes("/cities")) return json(200, { data: { list: [{ _id: "g", name: "Giza" }] } });
        if (req.url.includes("/deliveries?apiVersion=1")) {
          booked.push(JSON.parse(req.body!).businessReference);
          throw new Error("socket hang up"); // Bosta booked it; we never heard.
        }
        throw new Error(`unexpected ${req.url}`);
      },
    };
    await expect(sendToCourier(s.tenantId, s.orderId, "bosta", undefined, { transport: lost })).rejects.toMatchObject({ reason: "booking_unconfirmed" });
    const [pending] = await withTenant(s.tenantId, (tx) => tx.select().from(shipments));
    expect(pending).toMatchObject({ state: "pending", clientReference: booked[0] });
    expect((await getOrder(s.tenantId, s.orderId)).status).toBe("confirmed");
    await expect(sendToCourier(s.tenantId, s.orderId, "fake")).rejects.toMatchObject({ reason: "already_sent" });
    expect(await listSendableOrders(s.tenantId)).toEqual([]);

    const { reconcilePendingShipments } = await import("./sync");
    // Too young: an in-flight send is never reconciled out from under itself.
    expect(await reconcilePendingShipments({})).toMatchObject({ checked: 0 });
    const calls: TransportRequest[] = [];
    const transport: CourierTransport = {
      async request(req) {
        calls.push(req);
        if (req.url.endsWith("/deliveries/search")) return json(200, { data: { _id: "b9", trackingNumber: "999", businessReference: booked[0], state: { code: 10 } } });
        return json(200, { success: true });
      },
    };
    const later = new Date(Date.now() + 60 * 60_000);
    expect(await reconcilePendingShipments({ now: later }, { transport })).toMatchObject({ checked: 1, cancelled: 1 });
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", url: expect.stringContaining("/deliveries/business/999/terminate") });
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(shipments))).toEqual([]);
    const [evt] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "shipment.orphan_cancelled")));
    expect(evt.metadata).toMatchObject({ courier: "bosta", trackingNumber: "999" });
    // The order can be sent again.
    expect((await listSendableOrders(s.tenantId)).map((o) => o.id)).toEqual([s.orderId]);
  });

  it("a pending booking the courier never made is released without calling cancel", async () => {
    const s = await confirmed("send-never-booked");
    const account = await (await import("./accounts")).getCourierAccount(s.tenantId, "fake");
    await withTenant(s.tenantId, (tx) => tx.insert(shipments).values({
      tenantId: s.tenantId, orderId: s.orderId, courierAccountId: account.id, courier: "fake", state: "pending",
      clientReference: "never-booked", codAmount: "10.00", createdAt: new Date(Date.now() - 60 * 60_000),
    }));
    const { reconcilePendingShipments } = await import("./sync");
    expect(await reconcilePendingShipments({})).toMatchObject({ checked: 1, abandoned: 1, cancelled: 0 });
    expect(FakeCourier.cancelled.size).toBe(0);
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(shipments))).toEqual([]);
  });

  it("a definite refusal by the courier leaves no pending row", async () => {
    const s = await withBosta("send-refused-clean");
    const transport: CourierTransport = {
      async request(req) {
        if (req.url.includes("/cities")) return json(200, { data: { list: [{ _id: "g", name: "Giza" }] } });
        return json(400, { message: "Invalid phone" });
      },
    };
    await expect(sendToCourier(s.tenantId, s.orderId, "bosta", undefined, { transport })).rejects.toThrow(/Invalid phone/);
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(shipments))).toEqual([]);
  });
});

describe("cash on delivery stays right while the courier holds the parcel (review items 2, 6, 11)", () => {
  beforeEach(() => useCourierKey());

  it("re-reads the amount under the lock: an order marked paid while the courier was booking is not left collecting cash", async () => {
    const s = await confirmed("send-cod-race");
    await connectCourier(s.tenantId, { courier: "bosta", fields: { apiKey: "bosta-key-0001" } }, undefined, { transport: { request: async () => json(200, {}) } });
    const calls: TransportRequest[] = [];
    const transport: CourierTransport = {
      async request(req) {
        calls.push(req);
        if (req.url.includes("/cities")) return json(200, { data: { list: [{ _id: "g", name: "Giza" }] } });
        if (req.url.includes("/deliveries?apiVersion=1")) {
          await withTenant(s.tenantId, (tx) => tx.update(orders).set({ paymentStatus: "paid" }).where(eq(orders.id, s.orderId)));
          return json(200, { data: { _id: "b1", trackingNumber: "778" } });
        }
        return json(200, { success: true });
      },
    };
    await expect(sendToCourier(s.tenantId, s.orderId, "bosta", undefined, { transport })).rejects.toMatchObject({ reason: "cod_changed" });
    expect(calls.at(-1)).toMatchObject({ method: "DELETE", url: expect.stringContaining("/778/terminate") });
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(shipments))).toEqual([]);
  });

  it("refuses markPaid while the courier is to collect cash, unless the merchant confirms the courier will not collect", async () => {
    const { markPaid } = await import("@/server/ordering/service");
    const s = await confirmed("send-markpaid");
    await sendToCourier(s.tenantId, s.orderId, "fake");
    await expect(markPaid(s.tenantId, s.orderId, s.ownerId)).rejects.toMatchObject({ code: "courier_collects_cash" });
    expect((await getOrder(s.tenantId, s.orderId)).paymentStatus).toBe("unpaid");
    const paid = await markPaid(s.tenantId, s.orderId, s.ownerId, undefined, { courierWillNotCollect: true });
    expect(paid.paymentStatus).toBe("paid");
    const [evt] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "order.marked_paid")));
    expect(evt.metadata).toMatchObject({ courierWillNotCollect: true, courierCodAmount: expect.any(String) });
  });

  it("refuses a prepaid order and a COD above 30,000 EGP for Bosta before booking, leaving nothing behind", async () => {
    const s = await confirmed("send-bosta-limits");
    await connectCourier(s.tenantId, { courier: "bosta", fields: { apiKey: "bosta-key-0001" } }, undefined, { transport: { request: async () => json(200, {}) } });
    const transport: CourierTransport = { async request(req) { throw new Error(`must not call ${req.url}`); } };
    await withTenant(s.tenantId, (tx) => tx.update(orders).set({ paymentStatus: "paid" }).where(eq(orders.id, s.orderId)));
    await expect(sendToCourier(s.tenantId, s.orderId, "bosta", undefined, { transport })).rejects.toMatchObject({ reason: "prepaid_unsupported" });
    await withTenant(s.tenantId, (tx) => tx.update(orders).set({ paymentStatus: "unpaid", total: "30000.01" }).where(eq(orders.id, s.orderId)));
    await expect(sendToCourier(s.tenantId, s.orderId, "bosta", undefined, { transport })).rejects.toMatchObject({ reason: "cod_limit" });
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(shipments))).toEqual([]);
  });
});

describe("sendManyToCourier", () => {
  it("stops starting sends once its time budget is spent and tells the merchant which were not attempted (review item 5)", async () => {
    useCourierKey();
    const s = await confirmed("send-bulk-budget");
    const second = await anotherOrder(s);
    await transitionStatus(s.tenantId, second, "confirmed", s.ownerId);
    let calls = 0;
    const res = await sendManyToCourier(s.tenantId, [s.orderId, second], "fake", audit(s.ownerId), {}, { budgetMs: 1000, clockMs: () => (calls++ < 2 ? 0 : 1_000_000) });
    expect(res.sent).toHaveLength(1);
    expect(res.notAttempted).toEqual([{ orderId: second, orderNumber: expect.any(Number), reason: expect.stringContaining("send it again") }]);
    expect((await getOrder(s.tenantId, second)).status).toBe("confirmed");
  });

  it("the pages that send declare a duration that fits the bulk budget", async () => {
    const { BULK_SEND_BUDGET_MS } = await import("./send");
    const { readFileSync } = await import("node:fs");
    // Segment config must be a literal in the page file, so it is read as text.
    const duration = (p: string) => Number(/export const maxDuration = (\d+);/.exec(readFileSync(p, "utf8"))?.[1]);
    expect(duration("src/app/dashboard/orders/page.tsx") * 1000).toBeGreaterThan(BULK_SEND_BUDGET_MS + 30_000);
    expect(duration("src/app/dashboard/orders/[id]/page.tsx")).toBeGreaterThanOrEqual(60);
  });
});

describe("sendManyToCourier", () => {
  beforeEach(() => useCourierKey());

  it("sends each order independently and lists the refusals", async () => {
    const s = await confirmed("send-bulk");
    const second = await anotherOrder(s);
    await transitionStatus(s.tenantId, second, "confirmed", s.ownerId);
    const pending = await anotherOrder(s);

    expect((await listSendableOrders(s.tenantId)).map((o) => o.id).sort()).toEqual([s.orderId, second].sort());
    const res = await sendManyToCourier(s.tenantId, [s.orderId, pending, second], "fake", audit(s.ownerId));
    expect(res.sent.map((x) => x.orderId).sort()).toEqual([s.orderId, second].sort());
    expect(res.refused).toEqual([{ orderId: pending, orderNumber: expect.any(Number), reason: expect.stringContaining("confirm it first") }]);
    expect(await listSendableOrders(s.tenantId)).toEqual([]);
  });

  it("refuses more than the bulk limit", async () => {
    const s = await confirmed("send-bulk-cap");
    const ids = Array.from({ length: BULK_SEND_LIMIT + 1 }, (_, i) => `00000000-0000-0000-0000-${String(i).padStart(12, "0")}`);
    await expect(sendManyToCourier(s.tenantId, ids, "fake")).rejects.toMatchObject({ reason: "too_many" });
  });
});

describe("cancelShipmentAndOrder and labels", () => {
  beforeEach(() => useCourierKey());

  it("cancels at the courier, then the order, and returns the stock", async () => {
    const s = await confirmed("send-cancel", { stock: 3, quantity: 2 });
    const sent = await sendToCourier(s.tenantId, s.orderId, "fake");
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(1);
    await cancelShipmentAndOrder(s.tenantId, s.orderId, audit(s.ownerId));
    expect(FakeCourier.cancelled.has(sent.trackingNumber)).toBe(true);
    expect((await getOrder(s.tenantId, s.orderId)).status).toBe("cancelled");
    const [ship] = await withTenant(s.tenantId, (tx) => tx.select().from(shipments));
    expect(ship.state).toBe("cancelled");
    expect(await onHand(s.tenantId, s.stock!.itemId, s.stock!.locationId)).toBe(3);
    // A cancelled shipment frees the order to be booked again only if it were sendable; a cancelled order is not.
    await expect(sendToCourier(s.tenantId, s.orderId, "fake")).rejects.toMatchObject({ reason: "not_sendable" });
  });

  it("serves the airway bill as a PDF from the courier", async () => {
    const s = await confirmed("send-label");
    await expect(getShipmentLabel(s.tenantId, s.orderId)).rejects.toThrow(ShipmentRefusedError);
    const sent = await sendToCourier(s.tenantId, s.orderId, "fake");
    const { label, trackingNumber } = await getShipmentLabel(s.tenantId, s.orderId);
    expect(trackingNumber).toBe(sent.trackingNumber);
    expect(label.contentType).toBe("application/pdf");
    expect(label.bytes.subarray(0, 5).toString()).toBe("%PDF-");
  });
});
