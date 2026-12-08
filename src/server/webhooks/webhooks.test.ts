import { describe, it, expect } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { notifications } from "@/server/notifications/schema";
import { placeOrder, transitionStatus, markPaid } from "@/server/ordering/service";
import { updateProduct } from "@/server/catalog/service";
import { seedStoreWithKey } from "@/server/public-api/test-helpers";
import { webhookDeliveries, webhookDeliveryAttempts, webhookEndpoints, webhookEvents } from "./schema";
import {
  createWebhookEndpoint, listWebhookEndpoints, deleteWebhookEndpoint, setWebhookEndpointEnabled,
  sendTestEvent, retryDelivery, listDeliveries, updateWebhookEndpoint, WebhookInputError,
} from "./endpoints";
import { drainWebhookDeliveries, backoffMs, MAX_ATTEMPTS, DISABLE_AFTER_CONSECUTIVE_FAILURES } from "./dispatch";
import { verifyWebhookSignature } from "./crypto";
import type { WebhookRequest, WebhookTransport } from "./transport";
import { UnsafeWebhookUrlError } from "./url-guard";

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

function fakeTransport(status: number | null = 200) {
  const sent: WebhookRequest[] = [];
  const transport: WebhookTransport = async (req) => {
    sent.push(req);
    return { statusCode: status, error: status === null ? "timeout" : null, durationMs: 3 };
  };
  return { sent, transport, setStatus: (s: number | null) => { status = s; } };
}

async function store() {
  const s = await seedStoreWithKey(["orders:read"]);
  return s;
}

async function endpoint(s: { tenantId: string; ownerAudit: Parameters<typeof createWebhookEndpoint>[2] }, events = ["order.created"]) {
  return createWebhookEndpoint(s.tenantId, { url: "https://hooks.example.com/serveos?token=abc", events, personalDataAcknowledged: true }, s.ownerAudit, publicDns);
}

function placeTestOrder(s: { tenantId: string; branchId: string; productId: string }) {
  return placeOrder(s.tenantId, {
    branchId: s.branchId, fulfillmentType: "pickup", customerName: "Mona", customerPhone: "01012345678",
    lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
  });
}

describe("webhook endpoints (owner management)", () => {
  it("creates with the secret shown once, stored encrypted, audited by host only", async () => {
    const s = await store();
    const { endpoint: ep, secret } = await endpoint(s);
    expect(secret).toMatch(/^whsec_/);
    expect(ep).not.toHaveProperty("secretCiphertext");
    const [row] = await withTenant(s.tenantId, (tx) => tx.select().from(webhookEndpoints));
    expect(row.secretCiphertext).not.toContain(secret.slice(6));
    const [ev] = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "webhook.endpoint.created")));
    expect(ev.metadata).toMatchObject({ host: "hooks.example.com", events: ["order.created"] });
    expect(JSON.stringify(ev)).not.toContain("token=abc");
    expect(JSON.stringify(ev)).not.toContain(secret);
  });

  it("refuses an unsafe URL and unknown events; isolates tenants (RLS)", async () => {
    const a = await store();
    const b = await store();
    await expect(createWebhookEndpoint(a.tenantId, { url: "http://hooks.example.com", events: ["order.created"] }, a.ownerAudit, publicDns))
      .rejects.toBeInstanceOf(UnsafeWebhookUrlError);
    await expect(createWebhookEndpoint(a.tenantId, { url: "https://x.example.com", events: ["order.created"] }, a.ownerAudit,
      async () => [{ address: "10.0.0.7", family: 4 }])).rejects.toBeInstanceOf(UnsafeWebhookUrlError);
    await expect(createWebhookEndpoint(a.tenantId, { url: "https://hooks.example.com", events: ["order.deleted"] }, a.ownerAudit, publicDns))
      .rejects.toBeInstanceOf(WebhookInputError);
    const { endpoint: ep } = await endpoint(a);
    expect(await listWebhookEndpoints(b.tenantId)).toEqual([]);
    await expect(deleteWebhookEndpoint(b.tenantId, ep.id, b.ownerAudit)).rejects.toThrow("not found");
    await expect(updateWebhookEndpoint(a.tenantId, ep.id, { url: "https://169.254.169.254/" }, a.ownerAudit, publicDns))
      .rejects.toBeInstanceOf(UnsafeWebhookUrlError);
    expect(await db.select().from(webhookEndpoints)).toHaveLength(0); // FORCE RLS fails closed
  });
});

describe("outbox", () => {
  it("writes nothing for a tenant without endpoints", async () => {
    const s = await store();
    await placeTestOrder(s);
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(webhookEvents))).toHaveLength(0);
  });

  it("queues order.created in the order's transaction, only for subscribed active endpoints", async () => {
    const s = await store();
    await endpoint(s, ["order.created"]);
    await endpoint(s, ["product.updated"]);
    const { endpoint: off } = await endpoint(s, ["order.created"]);
    await setWebhookEndpointEnabled(s.tenantId, off.id, false, s.ownerAudit);
    const placed = await placeTestOrder(s);
    const events = await withTenant(s.tenantId, (tx) => tx.select().from(webhookEvents));
    expect(events).toHaveLength(1);
    expect(events[0].type).toBe("order.created");
    expect((events[0].payload as { order: { id: string; items: unknown[] } }).order).toMatchObject({ id: placed.orderId });
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(webhookDeliveries))).toHaveLength(1);
  });

  it("rolls back with the order", async () => {
    const s = await store();
    await endpoint(s);
    await expect(placeOrder(s.tenantId, {
      branchId: s.branchId, fulfillmentType: "pickup", customerName: "M", customerPhone: "01012345678",
      lines: [{ productId: s.productId, quantity: 1, selectedOptionIds: [] }],
      onPlaced: async () => { throw new Error("boom"); },
    })).rejects.toThrow("boom");
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(webhookEvents))).toHaveLength(0);
  });

  it("emits order.status_changed, order.paid and product.updated from the services", async () => {
    const s = await store();
    await endpoint(s, ["order.status_changed", "order.paid", "product.updated"]);
    const placed = await placeTestOrder(s);
    await transitionStatus(s.tenantId, placed.orderId, "confirmed", s.userId);
    await markPaid(s.tenantId, placed.orderId, s.userId);
    await updateProduct(s.tenantId, s.productId, { nameEn: "Renamed" });
    const events = await withTenant(s.tenantId, (tx) => tx.select().from(webhookEvents).orderBy(webhookEvents.createdAt));
    expect(events.map((e) => e.type).sort()).toEqual(["order.paid", "order.status_changed", "product.updated"]);
    const changed = events.find((e) => e.type === "order.status_changed")!.payload as Record<string, unknown>;
    expect(changed).toMatchObject({ previous_status: "pending", order: { status: "confirmed" } });
  });
});

describe("delivery worker", () => {
  it("signs each delivery so the documented verification accepts it, and logs the attempt", async () => {
    const s = await store();
    const { secret } = await endpoint(s);
    await placeTestOrder(s);
    const t = fakeTransport(200);
    const res = await drainWebhookDeliveries(t.transport, { tenantId: s.tenantId });
    expect(res).toEqual({ succeeded: 1, failed: 0 });
    const req = t.sent[0];
    expect(req.url).toBe("https://hooks.example.com/serveos?token=abc");
    expect(req.headers["serveos-event-type"]).toBe("order.created");
    expect(verifyWebhookSignature({
      secret, body: req.body, signatureHeader: req.headers["serveos-signature"], timestampHeader: req.headers["serveos-timestamp"],
    })).toBe(true);
    expect(JSON.parse(req.body)).toMatchObject({ type: "order.created", api_version: "v1", id: req.headers["serveos-event-id"] });
    const [d] = await withTenant(s.tenantId, (tx) => tx.select().from(webhookDeliveries));
    expect(d).toMatchObject({ status: "succeeded", attempts: 1, lastStatusCode: 200 });
    expect(await withTenant(s.tenantId, (tx) => tx.select().from(webhookDeliveryAttempts))).toHaveLength(1);
    expect((await drainWebhookDeliveries(t.transport, { tenantId: s.tenantId })).succeeded).toBe(0); // nothing due
  });

  it("backs off exponentially and goes dead after the last attempt", async () => {
    expect([0, 1, 2, 3, 6, 7].map(backoffMs)).toEqual([30_000, 60_000, 120_000, 240_000, 1_920_000, 3_600_000]);
    const s = await store();
    await endpoint(s);
    await placeTestOrder(s);
    const t = fakeTransport(500);
    for (let i = 0; i < MAX_ATTEMPTS; i++) {
      await drainWebhookDeliveries(t.transport, { tenantId: s.tenantId });
      const [d] = await withTenant(s.tenantId, (tx) => tx.select().from(webhookDeliveries));
      expect(d.attempts).toBe(i + 1);
      if (i + 1 < MAX_ATTEMPTS) {
        expect(d.status).toBe("failed");
        expect(d.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + backoffMs(i + 1) - 5_000);
        // make it due now
        await withTenant(s.tenantId, (tx) => tx.update(webhookDeliveries).set({ nextAttemptAt: sql`now() - interval '1 second'` }));
      } else {
        expect(d.status).toBe("dead");
        expect(d.lastStatusCode).toBe(500);
      }
    }
    expect(t.sent).toHaveLength(MAX_ATTEMPTS);
  });

  it("auto-disables an endpoint after repeated failures and tells the owners", async () => {
    const s = await store();
    const { endpoint: ep } = await endpoint(s);
    await withTenant(s.tenantId, (tx) => tx.update(webhookEndpoints).set({ consecutiveFailures: DISABLE_AFTER_CONSECUTIVE_FAILURES - 1 }));
    await placeTestOrder(s);
    await drainWebhookDeliveries(fakeTransport(null).transport, { tenantId: s.tenantId });
    const [row] = await withTenant(s.tenantId, (tx) => tx.select().from(webhookEndpoints));
    expect(row.status).toBe("disabled");
    const audit = await withTenant(s.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "webhook.endpoint.auto_disabled"), eq(auditEvents.entityId, ep.id))));
    expect(audit).toHaveLength(1);
    const notes = await withTenant(s.tenantId, (tx) => tx.select().from(notifications).where(eq(notifications.entityId, ep.id)));
    expect(notes).toHaveLength(1);

    // Disabled endpoints are not drained; re-enabling resumes the queued delivery.
    await withTenant(s.tenantId, (tx) => tx.update(webhookDeliveries).set({ nextAttemptAt: sql`now() - interval '1 second'` }));
    const ok = fakeTransport(204);
    expect((await drainWebhookDeliveries(ok.transport, { tenantId: s.tenantId })).succeeded).toBe(0);
    await setWebhookEndpointEnabled(s.tenantId, ep.id, true, s.ownerAudit);
    expect((await drainWebhookDeliveries(ok.transport, { tenantId: s.tenantId })).succeeded).toBe(1);
  });

  it("send test event and retry are immediate and audited", async () => {
    const s = await store();
    const { endpoint: ep } = await endpoint(s);
    const t = fakeTransport(410);
    const test = await sendTestEvent(s.tenantId, ep.id, s.ownerAudit, t.transport);
    expect(test.statusCode).toBe(410);
    expect(JSON.parse(t.sent[0].body).type).toBe("webhook.test");
    const [testDelivery] = await listDeliveries(s.tenantId, ep.id);
    expect(testDelivery).toMatchObject({ isTest: true, status: "dead", lastStatusCode: 410 });

    t.setStatus(200);
    const retried = await retryDelivery(s.tenantId, testDelivery.id, s.ownerAudit, t.transport);
    expect(retried.statusCode).toBe(200);
    const [after] = await listDeliveries(s.tenantId, ep.id);
    expect(after.status).toBe("succeeded");
    const actions = await withTenant(s.tenantId, (tx) => tx.select({ a: auditEvents.action }).from(auditEvents));
    expect(actions.map((r) => r.a)).toEqual(expect.arrayContaining(["webhook.endpoint.test_sent", "webhook.delivery.retried"]));
    await expect(retryDelivery(s.tenantId, testDelivery.id, s.ownerAudit, t.transport)).rejects.toThrow("not found");
  });
});
