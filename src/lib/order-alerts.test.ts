import { describe, it, expect } from "vitest";
import {
  initialAlertState, nextAlertState, alertNotification, alertPollMs, urlBase64ToUint8Array,
  subscribedWithKey, type AlertOrder,
} from "./order-alerts";

const order = (id: string, n = 1): AlertOrder => ({
  id, orderNumber: n, total: "230.00", fulfillmentType: "delivery",
});

describe("nextAlertState", () => {
  it("treats the first feed as the baseline — orders already there when the page opened never alert", () => {
    const { state, fresh } = nextAlertState(initialAlertState, { orders: [order("a")], cursor: "t1" });
    expect(fresh).toEqual([]);
    expect(state.cursor).toBe("t1");
  });

  it("alerts once for an order that appears after the baseline", () => {
    const base = nextAlertState(initialAlertState, { orders: [order("a")], cursor: "t1" }).state;
    const second = nextAlertState(base, { orders: [order("a"), order("b", 2)], cursor: "t2" });
    expect(second.fresh.map((o) => o.id)).toEqual(["b"]);
    expect(second.state.cursor).toBe("t2");
    // The overlap window returns it again on the next poll: no second alert.
    const third = nextAlertState(second.state, { orders: [order("b", 2)], cursor: "t3" });
    expect(third.fresh).toEqual([]);
  });

  it("does not grow its memory without bound", () => {
    let state = nextAlertState(initialAlertState, { orders: [], cursor: "t0" }).state;
    for (let i = 0; i < 500; i++) {
      state = nextAlertState(state, { orders: [order(`o${i}`, i)], cursor: `t${i}` }).state;
    }
    expect(state.seen.length).toBeLessThanOrEqual(200);
    expect(state.seen).toContain("o499");
  });
});

describe("alertNotification", () => {
  it("names the order by number, type and total only, tagged so a push for the same order replaces it", () => {
    expect(alertNotification(order("abc", 12))).toEqual({
      title: "New order #12",
      body: "Delivery · 230.00",
      url: "/dashboard/orders/abc",
      tag: "order-abc",
    });
  });
});

describe("alertPollMs", () => {
  it("polls every 8s on its own and relaxes only while the realtime channel is joined", () => {
    expect(alertPollMs(false)).toBe(8000);
    expect(alertPollMs(true)).toBe(60000);
  });
});

describe("urlBase64ToUint8Array", () => {
  it("decodes an unpadded URL-safe key to its raw bytes", () => {
    // 0xfb 0xff 0xfe → "+//+" in base64, "-__-" URL-safe.
    expect([...urlBase64ToUint8Array("-__-")]).toEqual([0xfb, 0xff, 0xfe]);
    expect([...urlBase64ToUint8Array("AQI")]).toEqual([1, 2]);
  });
});

describe("subscribedWithKey", () => {
  const bytes = (...b: number[]) => new Uint8Array(b).buffer;

  it("recognises a subscription made with the current VAPID key", () => {
    expect(subscribedWithKey(bytes(0xfb, 0xff, 0xfe), "-__-")).toBe(true);
  });

  it("spots one made with a different key — the sign of a key rotation", () => {
    expect(subscribedWithKey(bytes(0xfb, 0xff, 0xff), "-__-")).toBe(false);
    expect(subscribedWithKey(bytes(0xfb, 0xff), "-__-")).toBe(false);
  });

  it("gives the benefit of the doubt when the browser does not expose the key", () => {
    expect(subscribedWithKey(null, "-__-")).toBe(true);
    expect(subscribedWithKey(undefined, "-__-")).toBe(true);
  });
});
