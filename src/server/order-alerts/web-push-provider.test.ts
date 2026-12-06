import { describe, it, expect, vi, beforeEach } from "vitest";

const sendNotification = vi.fn();
vi.mock("web-push", () => ({ default: { sendNotification } }));

import { WebPushProvider } from "./web-push-provider";
import { PushSubscriptionGoneError } from "./provider";

const vapid = { publicKey: "pub", privateKey: "priv", subject: "mailto:ops@x.com" };
const target = { endpoint: "https://push.example/d", p256dh: "p", auth: "a" };
const message = { title: "New order #7", body: "Pickup · 114.00", url: "/dashboard/orders/abc", tag: "order-abc" };

describe("WebPushProvider", () => {
  // Braces matter: mockReset() returns the mock, and a function returned from
  // beforeEach is run as that test's teardown.
  beforeEach(() => { sendNotification.mockReset(); });

  it("sends the message as JSON, signed with the VAPID identity, urgent and short-lived", async () => {
    sendNotification.mockResolvedValue({ statusCode: 201 });
    await new WebPushProvider(vapid).send(target, message);
    const [subscription, payload, options] = sendNotification.mock.calls[0];
    expect(subscription).toEqual({ endpoint: target.endpoint, keys: { p256dh: "p", auth: "a" } });
    expect(JSON.parse(payload)).toEqual(message);
    expect(options).toMatchObject({ vapidDetails: vapid, urgency: "high" });
    expect(options.TTL).toBeLessThanOrEqual(15 * 60); // a stale "new order" is worse than none
    expect(options.timeout).toBeGreaterThan(0);
  });

  it.each([401, 403, 404, 410])("reports a %i from the push service as a subscription that is gone, keeping the status", async (statusCode) => {
    sendNotification.mockImplementation(async () => {
      throw Object.assign(new Error("Received unexpected response code"), { statusCode });
    });
    const failure = await new WebPushProvider(vapid).send(target, message).catch((e) => e);
    expect(failure).toBeInstanceOf(PushSubscriptionGoneError);
    expect(failure.statusCode).toBe(statusCode);
  });

  it("passes any other failure through untouched, so the subscription is kept", async () => {
    const outage = Object.assign(new Error("Received unexpected response code"), { statusCode: 503 });
    sendNotification.mockImplementation(async () => { throw outage; });
    await expect(new WebPushProvider(vapid).send(target, message)).rejects.toBe(outage);
  });
});
