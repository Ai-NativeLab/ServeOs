import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { randomBytes, createHash } from "node:crypto";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { placeOrder, transitionStatus } from "@/server/ordering/service";
import { users } from "@/server/auth/schema";
import { auditEvents } from "@/server/audit/schema";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { trackingEventOutbox } from "./schema";
import { SECRET_KEY_ENV } from "./secret-box";
import { updateTrackingSettings } from "./settings";
import { enqueuePurchaseRelay, drainTrackingOutbox, RELAY_MAX_ATTEMPTS } from "./relay";
import { FakeRelayProvider, RelaySendError, type MetaCredentials, type TiktokCredentials, type RelayProviders } from "./providers";
import { seedTrackingStore, webOrder } from "./test-helpers";

const h = (s: string) => createHash("sha256").update(s).digest("hex");
const audit = { actorUserId: null, actorType: "user" as const, fingerprint: emptyFingerprint(), roleKey: "owner" };
const campaign = {
  utmSource: "facebook", utmMedium: "paid", utmCampaign: "ramadan", utmTerm: null, utmContent: null,
  fbclid: "AbC_123", ttclid: "tt-1", gclid: null, referrer: "https://l.facebook.com/", landingPath: "/",
  firstSeenAt: 1_760_000_000_000,
};
const relay = { clientIp: "41.33.1.2", userAgent: "Mozilla/5.0", fbp: "fb.1.1760000000000.42", ttp: "ttp-1", eventSourceUrl: "https://s.serveos.tech/checkout" };

function fakes() {
  const meta = new FakeRelayProvider<MetaCredentials>("meta");
  const tiktok = new FakeRelayProvider<TiktokCredentials>("tiktok");
  return { meta, tiktok, providers: { meta, tiktok } as RelayProviders };
}

async function configure(tenantId: string, trigger: "placed" | "completed" = "placed") {
  await updateTrackingSettings(tenantId, {
    metaPixelId: "123456789012345", metaCapiToken: "EAAB-meta-secret", metaTestEventCode: "TEST123",
    tiktokPixelId: "CABCDEFGHIJ1234567890", tiktokEventsToken: "tt-secret", purchaseTrigger: trigger,
  }, audit);
}

const outbox = (tenantId: string) => withTenant(tenantId, (tx) => tx.select().from(trackingEventOutbox));

describe("server-side purchase relay", () => {
  let savedKey: string | undefined;
  beforeEach(() => {
    savedKey = process.env[SECRET_KEY_ENV];
    process.env[SECRET_KEY_ENV] = randomBytes(32).toString("base64");
  });
  afterEach(() => {
    if (savedKey === undefined) delete process.env[SECRET_KEY_ENV];
    else process.env[SECRET_KEY_ENV] = savedKey;
  });

  it("queues one purchase per configured vendor on placement and sends it with hashed identifiers", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("relay-placed");
    await configure(tenant.id);
    const res = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: campaign, adConsent: true, relay } });

    const rows = await outbox(tenant.id);
    expect(rows.map((r) => [r.provider, r.eventName, r.eventId, r.status]).sort()).toEqual([
      ["meta", "Purchase", `purchase-${res.orderId}`, "queued"],
      ["tiktok", "CompletePayment", `purchase-${res.orderId}`, "queued"],
    ]);
    // No token, no raw contact detail is ever stored in the outbox.
    const stored = JSON.stringify(rows);
    for (const secret of ["EAAB-meta-secret", "tt-secret", "ahmed@example.com", "01012345678"]) expect(stored).not.toContain(secret);

    const { meta, tiktok, providers } = fakes();
    expect(await drainTrackingOutbox(providers, { tenantId: tenant.id })).toEqual({ sent: 2, failed: 0, skipped: 0 });
    expect(meta.sent).toHaveLength(1);
    expect(meta.sent[0].creds).toEqual({ pixelId: "123456789012345", accessToken: "EAAB-meta-secret", testEventCode: "TEST123" });
    expect(meta.sent[0].payload).toMatchObject({
      eventId: `purchase-${res.orderId}`, orderId: res.orderId, currency: "EGP", value: Number(res.total),
      items: [{ id: pizza.id, name: "Margherita", price: 100, quantity: 2 }],
      eventSourceUrl: "https://s.serveos.tech/checkout",
      user: {
        emailHash: h("ahmed@example.com"), metaPhoneHash: h("201012345678"), tiktokPhoneHash: h("+201012345678"),
        countryHash: h("eg"), clientIp: "41.33.1.2", userAgent: "Mozilla/5.0",
        fbc: "fb.1.1760000000000.AbC_123", fbp: "fb.1.1760000000000.42", ttclid: "tt-1", ttp: "ttp-1",
      },
    });
    expect(tiktok.sent[0].creds).toEqual({ pixelCode: "CABCDEFGHIJ1234567890", accessToken: "tt-secret" });
    expect((await outbox(tenant.id)).every((r) => r.status === "sent")).toBe(true);

    // Sent once: a second drain, and a second enqueue, change nothing.
    await withTenant(tenant.id, (tx) => enqueuePurchaseRelay(tx, tenant.id, res.orderId, "placed"));
    expect(await drainTrackingOutbox(providers, { tenantId: tenant.id })).toEqual({ sent: 0, failed: 0, skipped: 0 });
    expect(meta.sent).toHaveLength(1);

    const relayed = await withTenant(tenant.id, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "tracking.purchase_relayed")));
    expect(relayed).toHaveLength(2);
  });

  it("relays nothing without advertising consent", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("relay-noconsent");
    await configure(tenant.id);
    await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: campaign, adConsent: false, relay } });
    expect(await outbox(tenant.id)).toHaveLength(0);
  });

  it("relays nothing for a store without tokens, or for a POS order", async () => {
    const plain = await seedTrackingStore("relay-unconfigured");
    await placeOrder(plain.tenant.id, { ...webOrder(plain.branch.id, plain.pizza.id), attribution: { data: campaign, adConsent: true, relay } });
    expect(await outbox(plain.tenant.id)).toHaveLength(0);

    const pos = await seedTrackingStore("relay-pos");
    await configure(pos.tenant.id);
    await placeOrder(pos.tenant.id, { ...webOrder(pos.branch.id, pos.pizza.id), channel: "pos", attribution: { data: campaign, adConsent: true, relay } });
    expect(await outbox(pos.tenant.id)).toHaveLength(0);
  });

  it("with the completed trigger, waits for completion and sends then", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("relay-completed");
    await configure(tenant.id, "completed");
    const res = await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: campaign, adConsent: true, relay } });
    expect(await outbox(tenant.id)).toHaveLength(0);

    const [owner] = await db.insert(users).values({ tenantId: tenant.id, name: "Owner" }).returning();
    for (const to of ["confirmed", "preparing", "ready", "completed"] as const) {
      await transitionStatus(tenant.id, res.orderId, to, owner.id);
    }
    const rows = await outbox(tenant.id);
    expect(rows.map((r) => r.provider).sort()).toEqual(["meta", "tiktok"]);
    expect(rows[0].eventId).toBe(`purchase-${res.orderId}`);
  });

  it("backs off on failure, gives up after the budget, and never records the token", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("relay-retry");
    await configure(tenant.id);
    await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: campaign, adConsent: true, relay } });
    const { meta, tiktok, providers } = fakes();
    meta.failWith = new RelaySendError("HTTP 500: upstream", true);
    tiktok.failWith = new RelaySendError("HTTP 500: upstream", true);

    expect(await drainTrackingOutbox(providers, { tenantId: tenant.id })).toEqual({ sent: 0, failed: 2, skipped: 0 });
    let rows = await outbox(tenant.id);
    expect(rows.every((r) => r.status === "failed" && r.attempts === 1 && r.nextAttemptAt > new Date())).toBe(true);
    // Not yet due: nothing is claimed.
    expect(await drainTrackingOutbox(providers, { tenantId: tenant.id })).toEqual({ sent: 0, failed: 0, skipped: 0 });

    for (let i = 1; i < RELAY_MAX_ATTEMPTS; i++) {
      await withTenant(tenant.id, (tx) => tx.update(trackingEventOutbox).set({ nextAttemptAt: new Date(0) }));
      await drainTrackingOutbox(providers, { tenantId: tenant.id });
    }
    await withTenant(tenant.id, (tx) => tx.update(trackingEventOutbox).set({ nextAttemptAt: new Date(0) }));
    expect(await drainTrackingOutbox(providers, { tenantId: tenant.id })).toEqual({ sent: 0, failed: 0, skipped: 0 });
    rows = await outbox(tenant.id);
    expect(rows.every((r) => r.attempts === RELAY_MAX_ATTEMPTS && r.lastError === "HTTP 500: upstream")).toBe(true);
    const gaveUp = await withTenant(tenant.id, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "tracking.relay_failed")));
    expect(gaveUp).toHaveLength(2);
    expect(JSON.stringify(gaveUp)).not.toContain("secret");
  });

  it("records a missing deployment key without sending, and skips a vendor the owner switched off", async () => {
    const { tenant, branch, pizza } = await seedTrackingStore("relay-nokey");
    await configure(tenant.id);
    await placeOrder(tenant.id, { ...webOrder(branch.id, pizza.id), attribution: { data: campaign, adConsent: true, relay } });
    const key = process.env[SECRET_KEY_ENV];
    delete process.env[SECRET_KEY_ENV];
    const { meta, providers } = fakes();
    expect(await drainTrackingOutbox(providers, { tenantId: tenant.id })).toEqual({ sent: 0, failed: 2, skipped: 0 });
    expect((await outbox(tenant.id)).every((r) => r.lastError === "secret_key_missing")).toBe(true);
    expect(meta.sent).toHaveLength(0);

    process.env[SECRET_KEY_ENV] = key;
    await updateTrackingSettings(tenant.id, {
      metaPixelId: "123456789012345", tiktokPixelId: "CABCDEFGHIJ1234567890", removeTiktokEventsToken: true,
    }, audit);
    await withTenant(tenant.id, (tx) => tx.update(trackingEventOutbox).set({ nextAttemptAt: new Date(0) }));
    expect(await drainTrackingOutbox(providers, { tenantId: tenant.id })).toEqual({ sent: 1, failed: 0, skipped: 1 });
  });

  it("keeps each tenant's queue to itself (FORCE RLS)", async () => {
    const a = await seedTrackingStore("relay-rls-a");
    const b = await seedTrackingStore("relay-rls-b");
    await configure(a.tenant.id);
    await placeOrder(a.tenant.id, { ...webOrder(a.branch.id, a.pizza.id), attribution: { data: campaign, adConsent: true, relay } });
    expect(await outbox(a.tenant.id)).toHaveLength(2);
    expect(await outbox(b.tenant.id)).toHaveLength(0);
    expect(await db.select().from(trackingEventOutbox)).toHaveLength(0);
  });
});
