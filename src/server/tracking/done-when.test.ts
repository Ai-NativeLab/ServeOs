import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { randomBytes } from "node:crypto";
import { placeOrder, getOrder } from "@/server/ordering/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { emitStorefrontEvent, drainQueuedEvents } from "@/lib/tracking/events";
import { vendorCalls } from "@/lib/tracking/dispatch";
import { purchaseFromOrder, browserSendsPurchase } from "@/lib/tracking/purchase";
import { sanitizeAttribution, captureAttribution } from "@/lib/tracking/attribution";
import { listOrderRows } from "@/app/dashboard/orders/order-rows";
import { SECRET_KEY_ENV } from "./secret-box";
import { updateTrackingSettings, getStorefrontTrackingConfig, configuredRelays } from "./settings";
import { getOrderAttribution, relayContextFromRequest } from "./attribution";
import { drainTrackingOutbox } from "./relay";
import { FakeRelayProvider, type MetaCredentials, type TiktokCredentials } from "./providers";
import { seedTrackingStore, webOrder } from "./test-helpers";

/**
 * G1's definition of done, end to end through the real code paths: with a fake
 * Meta provider, one purchase produces a browser event and a server event with
 * the same event id, and the order shows its campaign.
 */
describe("G1 done-when", () => {
  let savedKey: string | undefined;
  beforeEach(() => {
    savedKey = process.env[SECRET_KEY_ENV];
    process.env[SECRET_KEY_ENV] = randomBytes(32).toString("base64");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    if (savedKey === undefined) delete process.env[SECRET_KEY_ENV];
    else process.env[SECRET_KEY_ENV] = savedKey;
  });

  it("one purchase: browser event and server event share the event id; the order shows its campaign", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("g1-done");
    await updateTrackingSettings(tenant.id, { metaPixelId: "123456789012345", metaCapiToken: "EAAB-meta-secret" }, {
      actorUserId: null, actorType: "user", fingerprint: emptyFingerprint(), roleKey: "owner",
    });

    // The shopper lands from a Meta ad; the browser captures the campaign...
    const landed = captureAttribution(
      "https://g1-done.serveos.tech/?utm_source=facebook&utm_medium=paid&utm_campaign=eid-sale&fbclid=IwAR0xYz",
      "https://l.facebook.com/", Date.now() - 60_000,
    );
    // ...accepts the notice, and the checkout POST carries it (the route's own parsing).
    const res = await placeOrder(tenant.id, {
      ...webOrder(branch.id, pizza.id),
      attribution: {
        data: sanitizeAttribution(JSON.parse(JSON.stringify(landed))),
        adConsent: true,
        relay: relayContextFromRequest({
          forwardedFor: "41.33.1.2", realIp: null, userAgent: "Mozilla/5.0", fbp: "fb.1.1760000000000.42", ttp: undefined,
          referer: "https://g1-done.serveos.tech/checkout", host: "g1-done.serveos.tech",
        }),
      },
    });

    // Browser: the confirmation page's purchase, dispatched to the configured pixel.
    const order = await getOrder(tenant.id, res.orderId);
    const { purchaseTrigger } = await configuredRelays(tenant.id);
    expect(browserSendsPurchase(order, purchaseTrigger)).toBe(true);
    vi.stubGlobal("window", { dispatchEvent: () => true });
    vi.stubGlobal("CustomEvent", class extends Event {});
    emitStorefrontEvent({ name: "purchase", ...purchaseFromOrder(order) });
    const [browserEvent] = drainQueuedEvents();
    const calls = vendorCalls(browserEvent, await getStorefrontTrackingConfig(tenant.id), tenant.currency);
    const fbqPurchase = calls.find((c) => c[0] === "fbq" && c[2] === "Purchase")!;
    const browserEventId = (fbqPurchase[4] as { eventID: string }).eventID;

    // Server: the relay, through a fake Meta provider.
    const meta = new FakeRelayProvider<MetaCredentials>("meta");
    const tiktok = new FakeRelayProvider<TiktokCredentials>("tiktok");
    expect(await drainTrackingOutbox({ meta, tiktok }, { tenantId: tenant.id })).toEqual({ sent: 1, failed: 0, skipped: 0 });
    expect(meta.sent).toHaveLength(1);
    const serverEvent = meta.sent[0].payload;

    expect(browserEventId).toBe(`purchase-${res.orderId}`);
    expect(serverEvent.eventId).toBe(browserEventId);
    expect(serverEvent.value).toBe((fbqPurchase[3] as { value: number }).value);
    expect(serverEvent.user.fbc).toMatch(/^fb\.1\.\d+\.IwAR0xYz$/);

    // The order shows its campaign: on the detail page and in the list.
    expect(await getOrderAttribution(tenant.id, res.orderId)).toMatchObject({ source: "facebook", utmCampaign: "eid-sale", utmMedium: "paid" });
    const [row] = await listOrderRows(tenant.id, "facebook");
    expect(row).toMatchObject({ id: res.orderId, source: "facebook" });
  });
});
