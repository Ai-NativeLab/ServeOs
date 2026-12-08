import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { auditEvents } from "@/server/audit/schema";
import { notifications } from "@/server/notifications/schema";
import { withTenant } from "@/db/with-tenant";
import { seedApiTenant } from "@/server/public-api/test-helpers";
import { webhookDeliveries, webhookEndpoints, webhookEvents } from "./schema";
import { createWebhookEndpoint } from "./endpoints";
import { drainWebhookDeliveries } from "./dispatch";
import { kickWebhookDrain } from "./kick";
import { DELIVERY_TIMEOUT_MS, type WebhookRequest, type WebhookTransport } from "./transport";

const publicDns = async () => [{ address: "93.184.216.34", family: 4 }];

/** A tenant with one endpoint on `host` and `n` queued product.updated deliveries (no PII). */
async function tenantWithQueue(host: string, n: number) {
  const t = await seedApiTenant();
  const { endpoint } = await createWebhookEndpoint(
    t.tenantId, { url: `https://${host}/hook`, events: ["product.updated"] }, t.ownerAudit, publicDns,
  );
  await withTenant(t.tenantId, async (tx) => {
    for (let i = 0; i < n; i++) {
      const [ev] = await tx.insert(webhookEvents).values({ tenantId: t.tenantId, type: "product.updated", payload: { product: { id: `p${i}` } } }).returning();
      await tx.insert(webhookDeliveries).values({ tenantId: t.tenantId, endpointId: endpoint.id, eventId: ev.id });
    }
  });
  return { ...t, endpointId: endpoint.id };
}

/**
 * A fake clock plus a transport whose per-host latency advances it: the drain
 * reads time only through `clock`, so "slow" costs no real waiting.
 */
function clockedTransport(latencyByHost: Record<string, number>, status = 200) {
  let now = 1_000_000;
  const sent: string[] = [];
  const transport: WebhookTransport = async (req: WebhookRequest) => {
    const host = new URL(req.url).host;
    sent.push(host);
    const ms = latencyByHost[host] ?? 50;
    now += ms;
    return { statusCode: status, error: null, durationMs: ms };
  };
  return { transport, sent, clock: () => now };
}

async function statuses(tenantId: string) {
  const rows = await withTenant(tenantId, (tx) => tx.select({ status: webhookDeliveries.status }).from(webhookDeliveries));
  return rows.map((r) => r.status);
}

describe("drain fairness across tenants", () => {
  it("a slow tenant cannot starve a normal one: round-robin with a per-tenant budget", async () => {
    const slow = await tenantWithQueue("slow.example.com", 10);
    const normal = await tenantWithQueue("fast.example.com", 3);
    const t = clockedTransport({ "slow.example.com": 9_000, "fast.example.com": 100 });

    const res = await drainWebhookDeliveries(t.transport, { clock: t.clock, perTenantBudgetMs: 20_000, deadlineMs: 240_000 });

    // Every one of the normal tenant's deliveries went out…
    expect((await statuses(normal.tenantId)).filter((s) => s === "succeeded")).toHaveLength(3);
    // …interleaved with the slow one rather than queued behind it…
    const firstFast = t.sent.indexOf("fast.example.com");
    expect(firstFast).toBeLessThanOrEqual(1);
    // …and the slow tenant stopped once it had used its budget (9 s × 3 > 20 s).
    const slowSends = t.sent.filter((h) => h === "slow.example.com").length;
    expect(slowSends).toBe(3);
    expect(res.succeeded).toBe(3 + slowSends);
    // The rest of the slow tenant's queue is untouched, not stuck in `sending`.
    expect((await statuses(slow.tenantId)).filter((s) => s === "pending")).toHaveLength(10 - slowSends);
  });

  it("checks the overall deadline before each send, leaving room for a full timeout", async () => {
    await tenantWithQueue("a.example.com", 5);
    await tenantWithQueue("b.example.com", 5);
    const t = clockedTransport({ "a.example.com": 4_000, "b.example.com": 4_000 });
    const deadlineMs = DELIVERY_TIMEOUT_MS + 12_000;
    await drainWebhookDeliveries(t.transport, { clock: t.clock, perTenantBudgetMs: 60_000, deadlineMs });
    // Sends start at 0, 4, 8, 12 s; one starting at 16 s could run past 22 s.
    expect(t.sent).toHaveLength(4);
  });

  it("one tenant's failure never stops the others", async () => {
    const broken = await tenantWithQueue("broken.example.com", 2);
    const ok = await tenantWithQueue("ok.example.com", 2);
    const transport: WebhookTransport = async (req) => {
      if (req.url.includes("broken.example.com")) throw new Error("transport exploded");
      return { statusCode: 200, error: null, durationMs: 5 };
    };
    const res = await drainWebhookDeliveries(transport);
    expect(res.succeeded).toBe(2);
    expect((await statuses(ok.tenantId)).every((s) => s === "succeeded")).toBe(true);
    expect((await statuses(broken.tenantId)).some((s) => s === "succeeded")).toBe(false);
  });

  it("an endpoint deleted while its delivery is in flight is skipped without a foreign-key failure", async () => {
    const gone = await tenantWithQueue("gone.example.com", 2);
    const other = await tenantWithQueue("other.example.com", 1);
    const transport: WebhookTransport = async (req) => {
      if (req.url.includes("gone.example.com")) {
        await withTenant(gone.tenantId, (tx) => tx.delete(webhookEndpoints).where(eq(webhookEndpoints.id, gone.endpointId)));
      }
      return { statusCode: 200, error: null, durationMs: 5 };
    };
    const res = await drainWebhookDeliveries(transport);
    expect((await statuses(other.tenantId))).toEqual(["succeeded"]);
    expect(res.succeeded).toBeGreaterThanOrEqual(1);
  });
});

describe("slow receivers", () => {
  it("throttles an endpoint once most of its last 20 deliveries took over 5 s, and warns the owner once", async () => {
    const t = await tenantWithQueue("sluggish.example.com", 25);
    const slow = clockedTransport({ "sluggish.example.com": 6_000 });
    await drainWebhookDeliveries(slow.transport, { clock: slow.clock, perTenantBudgetMs: 10 * 60_000, deadlineMs: 60 * 60_000 });

    // 11 of 20 is "most": the 11th slow success trips it, and a throttled endpoint is not claimed again this run.
    expect(slow.sent).toHaveLength(11);
    const [ep] = await withTenant(t.tenantId, (tx) => tx.select().from(webhookEndpoints));
    expect(ep.status).toBe("active"); // slow but working: throttled, not disabled
    expect(ep.slowSince).not.toBeNull();
    expect(ep.throttledUntil!.getTime()).toBeGreaterThan(Date.now());
    const notes = await withTenant(t.tenantId, (tx) => tx.select().from(notifications).where(eq(notifications.entityId, t.endpointId)));
    expect(notes).toHaveLength(1);
    expect(notes[0].body).toContain("sluggish.example.com");
    const audit = await withTenant(t.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.action, "webhook.endpoint.throttled"), eq(auditEvents.entityId, t.endpointId))));
    expect(audit).toHaveLength(1);

    // Still slow on the next due turn: one more delivery, no second warning.
    await withTenant(t.tenantId, (tx) => tx.update(webhookEndpoints).set({ throttledUntil: new Date(Date.now() - 1000) }));
    await drainWebhookDeliveries(slow.transport, { clock: slow.clock, perTenantBudgetMs: 10 * 60_000, deadlineMs: 60 * 60_000 });
    expect(slow.sent).toHaveLength(12);
    expect(await withTenant(t.tenantId, (tx) => tx.select().from(notifications).where(eq(notifications.entityId, t.endpointId)))).toHaveLength(1);
  });

  it("lifts the throttle once the slow deliveries are no longer most of the last 20", async () => {
    const t = await tenantWithQueue("recovering.example.com", 30);
    const slow = clockedTransport({ "recovering.example.com": 6_000 });
    await drainWebhookDeliveries(slow.transport, { clock: slow.clock, perTenantBudgetMs: 10 * 60_000, deadlineMs: 60 * 60_000 });
    const fast = clockedTransport({ "recovering.example.com": 200 });
    for (let i = 0; i < 10; i++) {
      await withTenant(t.tenantId, (tx) => tx.update(webhookEndpoints).set({ throttledUntil: new Date(Date.now() - 1000) }));
      await drainWebhookDeliveries(fast.transport, { clock: fast.clock, limitPerTenant: 1 });
    }
    const [ep] = await withTenant(t.tenantId, (tx) => tx.select().from(webhookEndpoints));
    expect(ep.slowSince).toBeNull();
    expect(ep.throttledUntil).toBeNull();
  });
});

describe("post-response kick", () => {
  it("drains only the kicking tenant, within a short budget", async () => {
    const mine = await tenantWithQueue("mine.example.com", 10);
    const theirs = await tenantWithQueue("theirs.example.com", 3);
    const t = clockedTransport({ "mine.example.com": 9_000 });
    await kickWebhookDrain(mine.tenantId, t.transport, t.clock);
    expect(t.sent.every((h) => h === "mine.example.com")).toBe(true);
    expect(t.sent.length).toBeLessThanOrEqual(2); // 15 s budget: a third 9 s send never starts
    expect(t.sent.length).toBeGreaterThan(0);
    expect((await statuses(theirs.tenantId)).every((s) => s === "pending")).toBe(true);
  });
});
