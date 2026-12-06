import { describe, it, expect, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { users, roles, userRoles } from "@/server/auth/schema";
import { FakeEmailProvider } from "@/server/email/fake-provider";
import { ResendEmailProvider } from "@/server/email/resend-provider";
import { EmailNotConfiguredError } from "@/server/email/provider";
import { notifications, notificationOutbox } from "./schema";
import { notify } from "./service";
import { drainOutbox, MAX_ATTEMPTS, retryDelayMs, CONFIG_RETRY_MS, MAX_AGE_MS } from "./worker";

const HOUR = 60 * 60 * 1000;
const DAY = 24 * HOUR;

async function seed(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", vertical: "restaurant" }).returning();
  const [u] = await db.insert(users).values({ tenantId: t.id, name: "O", email: `o-${slug}@x.com`, status: "active" }).returning();
  const [r] = await db.insert(roles).values({ tenantId: t.id, key: "owner", name: "owner" }).returning();
  await db.insert(userRoles).values({ userId: u.id, roleId: r.id });
  return t.id;
}
const enqueue = (tenantId: string) =>
  notify({ tenantId }, {
    type: "po_sent", severity: "info", title: "PO-9 sent", body: "b",
    targets: [{ role: "owner" }], channels: ["email"], emailPayload: { poNumber: "PO-9" },
  });
const row = async (tenantId: string) =>
  (await withTenant(tenantId, (tx) => tx.select().from(notificationOutbox)))[0];

/**
 * The drain used to run once a day, so five attempts spanned five days. It now
 * runs every five minutes, and the SAME five attempts would be spent inside
 * half an hour — one short provider outage would drop a supplier's purchase
 * order for good. The schedule below is what keeps the old survival time.
 */
describe("email retry schedule", () => {
  it("backs off exponentially from one minute", () => {
    expect(retryDelayMs(1)).toBe(60_000);
    expect(retryDelayMs(2)).toBe(120_000);
    expect(retryDelayMs(3)).toBe(240_000);
  });

  it("never waits longer than six hours between attempts", () => {
    for (let a = 1; a <= MAX_ATTEMPTS; a++) expect(retryDelayMs(a)).toBeLessThanOrEqual(6 * HOUR);
    expect(retryDelayMs(MAX_ATTEMPTS)).toBe(6 * HOUR);
  });

  it("keeps trying for at least five days before giving up", () => {
    // Attempt N+1 happens retryDelayMs(N) after failure N; the last failure is MAX_ATTEMPTS.
    let horizon = 0;
    for (let a = 1; a < MAX_ATTEMPTS; a++) horizon += retryDelayMs(a);
    expect(horizon).toBeGreaterThanOrEqual(5 * DAY);
  });

  it("survives a 30-minute outage with the drain running every five minutes", async () => {
    const tenantId = await seed("rt-1");
    await enqueue(tenantId);
    const p = new FakeEmailProvider();

    // Seven ticks, five minutes apart, with the provider down throughout.
    for (let tick = 0; tick < 7; tick++) {
      p.failNext = new Error("provider down");
      await withTenant(tenantId, (tx) => tx.update(notificationOutbox)
        .set({ nextAttemptAt: new Date(Date.now() - 1000) }).where(eq(notificationOutbox.status, "failed")));
      await drainOutbox(p);
    }
    expect((await row(tenantId)).attempts).toBeLessThan(MAX_ATTEMPTS);

    // The provider comes back: the email still goes.
    p.failNext = null;
    await withTenant(tenantId, (tx) => tx.update(notificationOutbox).set({ nextAttemptAt: new Date(Date.now() - 1000) }));
    expect((await drainOutbox(p)).sent).toBe(1);
  });
});

describe("a configuration error is not an attempt", () => {
  const saved = process.env.RESEND_API_KEY;
  afterEach(() => { if (saved === undefined) delete process.env.RESEND_API_KEY; else process.env.RESEND_API_KEY = saved; });

  it("Resend reports a missing API key as a configuration error", async () => {
    delete process.env.RESEND_API_KEY;
    await expect(new ResendEmailProvider().send({
      from: "a@x.com", to: "b@x.com", subject: "s", html: "h", idempotencyKey: "k",
    })).rejects.toBeInstanceOf(EmailNotConfiguredError);
  });

  it("leaves the row queued with its attempts untouched, however many times the drain runs", async () => {
    const tenantId = await seed("rt-2");
    await enqueue(tenantId);
    const notConfigured = { name: "resend", send: async () => { throw new EmailNotConfiguredError("RESEND_API_KEY is not set"); } };

    for (let i = 0; i < MAX_ATTEMPTS + 5; i++) {
      await withTenant(tenantId, (tx) => tx.update(notificationOutbox).set({ nextAttemptAt: new Date(Date.now() - 1000) }));
      const res = await drainOutbox(notConfigured);
      expect(res.failed).toBe(0);
    }

    const r = await row(tenantId);
    expect(r.status).toBe("queued");
    expect(r.attempts).toBe(0);
    expect(r.lastError).toMatch(/RESEND_API_KEY/);
    expect(r.nextAttemptAt.getTime()).toBeGreaterThan(Date.now() + CONFIG_RETRY_MS - 60_000);
    // Nobody's inbox is told an email "could not be delivered": it has not failed.
    expect(await withTenant(tenantId, (tx) => tx.select().from(notifications))).toHaveLength(0);

    // The key is set: the very same row is sent.
    await withTenant(tenantId, (tx) => tx.update(notificationOutbox).set({ nextAttemptAt: new Date(Date.now() - 1000) }));
    expect((await drainOutbox(new FakeEmailProvider())).sent).toBe(1);
  });

  it("stops asking the provider for the rest of the pass once it says it is not configured", async () => {
    const tenantId = await seed("rt-3");
    await enqueue(tenantId);
    await enqueue(tenantId);
    let calls = 0;
    const notConfigured = { name: "resend", send: async () => { calls++; throw new EmailNotConfiguredError("RESEND_API_KEY is not set"); } };

    await drainOutbox(notConfigured);

    expect(calls).toBe(1);
    const rows = await withTenant(tenantId, (tx) => tx.select().from(notificationOutbox));
    expect(rows.map((r) => [r.status, r.attempts])).toEqual([["queued", 0], ["queued", 0]]);
  });

  it("does give up on a row that has waited past the retry horizon, and tells the owner", async () => {
    const tenantId = await seed("rt-4");
    await enqueue(tenantId);
    await withTenant(tenantId, (tx) => tx.update(notificationOutbox).set({ createdAt: new Date(Date.now() - MAX_AGE_MS - HOUR) }));
    const notConfigured = { name: "resend", send: async () => { throw new EmailNotConfiguredError("RESEND_API_KEY is not set"); } };

    const res = await drainOutbox(notConfigured);

    expect(res.failed).toBe(1);
    const r = await row(tenantId);
    expect(r.status).toBe("failed");
    expect(r.attempts).toBe(MAX_ATTEMPTS);
    const alerts = await withTenant(tenantId, (tx) => tx.select().from(notifications));
    expect(alerts).toHaveLength(1);
  });
});

describe("the drain's deadline", () => {
  it("stops sending when its time budget is spent and hands the rest back for the next run", async () => {
    const tenantId = await seed("rt-5");
    await enqueue(tenantId);
    const p = new FakeEmailProvider();

    const res = await drainOutbox(p, { budgetMs: -1 });

    expect(res.sent).toBe(0);
    expect(p.sent).toHaveLength(0);
    // Not left "sending" behind a five-minute stall lease: immediately claimable.
    expect((await drainOutbox(p)).sent).toBe(1);
  });
});
