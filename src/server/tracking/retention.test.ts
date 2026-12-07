import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomBytes } from "node:crypto";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { placeOrder } from "@/server/ordering/service";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { orderAttribution, trackingEventOutbox } from "./schema";
import { SECRET_KEY_ENV } from "./secret-box";
import { updateTrackingSettings } from "./settings";
import { purgeTrackingData, ATTRIBUTION_CONTEXT_RETENTION_DAYS, OUTBOX_RETENTION_DAYS } from "./retention";
import { seedTrackingStore, webOrder } from "./test-helpers";

const DAY = 24 * 3600_000;
const relay = { clientIp: "41.33.1.2", userAgent: "Mozilla/5.0", fbp: "fb.1.1.2", ttp: "t", eventSourceUrl: "https://s.serveos.tech/checkout" };
const campaign = { utmSource: "facebook", utmMedium: null, utmCampaign: "c", utmTerm: null, utmContent: null, fbclid: null, ttclid: null, gclid: null, referrer: null, landingPath: "/", firstSeenAt: null };

describe("tracking data retention", () => {
  let savedKey: string | undefined;
  beforeEach(() => {
    savedKey = process.env[SECRET_KEY_ENV];
    process.env[SECRET_KEY_ENV] = randomBytes(32).toString("base64");
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env[SECRET_KEY_ENV];
    else process.env[SECRET_KEY_ENV] = savedKey;
  });

  it("defaults to 90 days for the shopper's IP and browser, 30 for finished relay payloads", () => {
    expect(ATTRIBUTION_CONTEXT_RETENTION_DAYS).toBe(90);
    expect(OUTBOX_RETENTION_DAYS).toBe(30);
  });

  it("clears IP and user agent after 90 days, keeping the campaign; deletes finished outbox rows after 30 days", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("retention");
    await updateTrackingSettings(tenant.id, { metaPixelId: "123456789012345", metaCapiToken: "tok" },
      { actorUserId: null, actorType: "user", fingerprint: emptyFingerprint(), roleKey: "owner" });
    const old = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: campaign, adConsent: true, relay } });
    const recent = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: campaign, adConsent: true, relay } });
    const queued = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: campaign, adConsent: true, relay } });

    const now = new Date();
    await withTenant(tenant.id, async (tx) => {
      await tx.update(orderAttribution).set({ createdAt: new Date(now.getTime() - 91 * DAY) }).where(eq(orderAttribution.orderId, old.orderId));
      await tx.update(orderAttribution).set({ createdAt: new Date(now.getTime() - 89 * DAY) }).where(eq(orderAttribution.orderId, recent.orderId));
      await tx.update(trackingEventOutbox).set({ status: "sent", createdAt: new Date(now.getTime() - 31 * DAY) }).where(eq(trackingEventOutbox.orderId, old.orderId));
      await tx.update(trackingEventOutbox).set({ status: "abandoned", createdAt: new Date(now.getTime() - 31 * DAY) }).where(eq(trackingEventOutbox.orderId, recent.orderId));
      // Still waiting to be sent: kept however old.
      await tx.update(trackingEventOutbox).set({ createdAt: new Date(now.getTime() - 31 * DAY) }).where(eq(trackingEventOutbox.orderId, queued.orderId));
    });

    expect(await purgeTrackingData(now)).toEqual({ attributionsCleared: 1, outboxDeleted: 2 });

    const rows = await withTenant(tenant.id, (tx) => tx.select().from(orderAttribution));
    const byOrder = new Map(rows.map((r) => [r.orderId, r]));
    expect(byOrder.get(old.orderId)).toMatchObject({ clientIp: null, userAgent: null, utmCampaign: "c", source: "facebook" });
    expect(byOrder.get(recent.orderId)).toMatchObject({ clientIp: "41.33.1.2", userAgent: "Mozilla/5.0" });
    expect((await withTenant(tenant.id, (tx) => tx.select().from(trackingEventOutbox))).map((r) => r.orderId)).toEqual([queued.orderId]);

    const purged = await withTenant(tenant.id, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "tracking.data_purged")));
    expect(purged).toHaveLength(1);
    expect(await purgeTrackingData(now)).toEqual({ attributionsCleared: 0, outboxDeleted: 0 });
  });
});
