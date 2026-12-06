import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { auditEvents } from "@/server/audit/schema";
import { paymentProofUploads } from "./proof.schema";
import { purgeStalePaymentProofs } from "./proof-cleanup";

const STORAGE = "https://proj.supabase.co";
const HOUR = 60 * 60_000;

beforeEach(() => {
  vi.stubEnv("SUPABASE_URL", STORAGE);
  vi.stubEnv("SUPABASE_SERVICE_ROLE_KEY", "service-key");
});
afterEach(() => vi.unstubAllEnvs());

async function tenant(slug: string) {
  const [t] = await db.insert(tenants).values({ slug, name: "T", country: "EG", status: "active" }).returning();
  return t.id;
}
async function upload(tenantId: string, name: string, over: Partial<typeof paymentProofUploads.$inferInsert> = {}) {
  const [row] = await withTenant(tenantId, (tx) => tx.insert(paymentProofUploads)
    .values({ tenantId, path: `${tenantId}/${name}.jpg`, contentType: "image/jpeg", sizeBytes: 10, ...over }).returning());
  return row;
}
const names = async (tenantId: string) =>
  (await withTenant(tenantId, (tx) => tx.select().from(paymentProofUploads))).map((r) => r.path.split("/")[1]).sort();
const storage = (ok = true) => vi.fn(async (_u: string | URL | Request, _i?: RequestInit) => new Response("[]", { status: ok ? 200 : 500 }));
const deleted = (f: ReturnType<typeof storage>) =>
  f.mock.calls.flatMap(([, init]) => (JSON.parse(String(init?.body)) as { prefixes: string[] }).prefixes.map((p) => p.split("/")[1])).sort();

describe("purgeStalePaymentProofs", () => {
  it("deletes receipts never attached to an order after 24 hours, and replaced ones at once", async () => {
    const t = await tenant("purge-1");
    const now = new Date();
    const ago = (h: number) => new Date(now.getTime() - h * HOUR);
    await upload(t, "fresh");                                           // an hour-old upload still at checkout
    await upload(t, "abandoned", { createdAt: ago(25) });               // never ordered
    await upload(t, "almost", { createdAt: ago(23) });                  // not yet 24h
    await upload(t, "replaced", { replacedAt: ago(0.1) });              // superseded minutes ago
    await upload(t, "attached-old", { createdAt: ago(200), attachedAt: ago(199) }); // belongs to an order: kept forever

    const fetchImpl = storage();
    const result = await purgeStalePaymentProofs({ now, fetchImpl: fetchImpl as unknown as typeof fetch });

    expect(result).toEqual({ deleted: 2, failed: 0 });
    expect(deleted(fetchImpl)).toEqual(["abandoned.jpg", "replaced.jpg"]);
    expect(await names(t)).toEqual(["almost.jpg", "attached-old.jpg", "fresh.jpg"]);
    expect(String(fetchImpl.mock.calls[0][0])).toBe(`${STORAGE}/storage/v1/object/payment-proofs`);
  });

  it("keeps the ledger row when storage could not delete the file, so the next run retries", async () => {
    const t = await tenant("purge-fail");
    await upload(t, "abandoned", { createdAt: new Date(Date.now() - 30 * HOUR) });
    const result = await purgeStalePaymentProofs({ fetchImpl: storage(false) as unknown as typeof fetch });
    expect(result).toEqual({ deleted: 0, failed: 1 });
    expect(await names(t)).toEqual(["abandoned.jpg"]);
  });

  it("works through every store, each inside its own tenant scope", async () => {
    const a = await tenant("purge-a");
    const b = await tenant("purge-b");
    await upload(a, "a-old", { createdAt: new Date(Date.now() - 30 * HOUR) });
    await upload(b, "b-old", { createdAt: new Date(Date.now() - 30 * HOUR) });
    await upload(b, "b-new");
    const fetchImpl = storage();
    expect(await purgeStalePaymentProofs({ fetchImpl: fetchImpl as unknown as typeof fetch })).toEqual({ deleted: 2, failed: 0 });
    expect(await names(a)).toEqual([]);
    expect(await names(b)).toEqual(["b-new.jpg"]);
  });

  it("records one summary audit event per store it purged, and none where it purged nothing", async () => {
    const a = await tenant("purge-audit-a");
    const b = await tenant("purge-audit-b");
    await upload(a, "one", { createdAt: new Date(Date.now() - 30 * HOUR) });
    await upload(a, "two", { replacedAt: new Date() });
    await upload(b, "kept");
    await purgeStalePaymentProofs({ fetchImpl: storage() as unknown as typeof fetch });

    const events = (id: string) => withTenant(id, (tx) => tx.select().from(auditEvents).where(eq(auditEvents.action, "payment.proofs_purged")));
    const [event] = await events(a);
    expect(event.actorType).toBe("system");
    expect(event.metadata).toMatchObject({ count: 2 });
    expect(await events(a)).toHaveLength(1);
    expect(await events(b)).toHaveLength(0);
  });

  it("does nothing, and calls nothing, when there is nothing stale", async () => {
    const t = await tenant("purge-none");
    await upload(t, "fresh");
    const fetchImpl = storage();
    expect(await purgeStalePaymentProofs({ fetchImpl: fetchImpl as unknown as typeof fetch })).toEqual({ deleted: 0, failed: 0 });
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});
