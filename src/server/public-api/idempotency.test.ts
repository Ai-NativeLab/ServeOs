import { describe, it, expect } from "vitest";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { apiIdempotencyKeys } from "./schema";
import { beginIdempotent, completeIdempotent, releaseIdempotent, sweepIdempotencyKeys } from "./idempotency";
import { PublicApiError } from "./errors";
import { seedApiKey } from "./test-helpers";

describe("idempotency keys", () => {
  it("proceeds once, then replays the stored response", async () => {
    const k = await seedApiKey(["products:write"]);
    const first = await beginIdempotent(k.tenantId, k.keyId, "abc", "h1");
    expect(first.kind).toBe("proceed");
    if (first.kind !== "proceed") return;
    await completeIdempotent(k.tenantId, first.recordId, 201, { data: { id: "p1" } });
    const again = await beginIdempotent(k.tenantId, k.keyId, "abc", "h1");
    expect(again).toEqual({ kind: "replay", status: 201, body: { data: { id: "p1" } }, personalData: null });
  });

  it("refuses the same key with a different request, and a key still in flight", async () => {
    const k = await seedApiKey(["products:write"]);
    await beginIdempotent(k.tenantId, k.keyId, "abc", "h1");
    await expect(beginIdempotent(k.tenantId, k.keyId, "abc", "h2")).rejects.toMatchObject({ status: 422, code: "idempotency_key_reused" });
    await expect(beginIdempotent(k.tenantId, k.keyId, "abc", "h1")).rejects.toMatchObject({ status: 409, code: "idempotency_in_progress" });
  });

  it("retakes an abandoned in-flight row after 5 minutes, and a released row immediately", async () => {
    const k = await seedApiKey(["products:write"]);
    const t0 = new Date("2026-12-09T10:00:00Z");
    const first = await beginIdempotent(k.tenantId, k.keyId, "abc", "h1", t0);
    expect(first.kind).toBe("proceed");
    await expect(beginIdempotent(k.tenantId, k.keyId, "abc", "h1", new Date("2026-12-09T10:04:00Z"))).rejects.toBeInstanceOf(PublicApiError);
    const retaken = await beginIdempotent(k.tenantId, k.keyId, "abc", "h1", new Date("2026-12-09T10:06:00Z"));
    expect(retaken.kind).toBe("proceed");
    if (retaken.kind !== "proceed") return;
    await releaseIdempotent(k.tenantId, retaken.recordId);
    expect((await beginIdempotent(k.tenantId, k.keyId, "abc", "h1")).kind).toBe("proceed");
  });

  it("is scoped per key and isolated per tenant (RLS)", async () => {
    const a = await seedApiKey(["products:write"]);
    const b = await seedApiKey(["products:write"]);
    expect((await beginIdempotent(a.tenantId, a.keyId, "same", "h1")).kind).toBe("proceed");
    expect((await beginIdempotent(b.tenantId, b.keyId, "same", "h2")).kind).toBe("proceed");
    expect(await withTenant(b.tenantId, (tx) => tx.select().from(apiIdempotencyKeys))).toHaveLength(1);
    expect(await db.select().from(apiIdempotencyKeys)).toHaveLength(0); // FORCE RLS fails closed
  });

  it("sweeps rows older than 24 hours", async () => {
    const k = await seedApiKey(["products:write"]);
    await beginIdempotent(k.tenantId, k.keyId, "old", "h", new Date("2026-12-07T10:00:00Z"));
    await beginIdempotent(k.tenantId, k.keyId, "new", "h", new Date("2026-12-09T09:00:00Z"));
    await sweepIdempotencyKeys(new Date("2026-12-09T10:00:00Z"));
    const rows = await withTenant(k.tenantId, (tx) => tx.select().from(apiIdempotencyKeys));
    expect(rows.map((r) => r.idempotencyKey)).toEqual(["new"]);
  });

  it("never replays or refuses on a record older than 24 hours, swept or not", async () => {
    const k = await seedApiKey(["products:write"]);
    const t0 = new Date("2026-12-07T10:00:00Z");
    const first = await beginIdempotent(k.tenantId, k.keyId, "stale", "h1", t0);
    if (first.kind !== "proceed") throw new Error("expected proceed");
    await completeIdempotent(k.tenantId, first.recordId, 201, { data: { id: "p1" } });
    const later = new Date("2026-12-08T10:00:01Z"); // 24 h + 1 s, no sweep in between
    expect((await beginIdempotent(k.tenantId, k.keyId, "stale", "h1", later)).kind).toBe("proceed");
    const other = await seedApiKey(["products:write"]);
    const o1 = await beginIdempotent(other.tenantId, other.keyId, "stale", "h1", t0);
    if (o1.kind !== "proceed") throw new Error("expected proceed");
    await completeIdempotent(other.tenantId, o1.recordId, 201, { data: {} });
    // A different request under the same, expired key is a new request, not idempotency_key_reused.
    expect((await beginIdempotent(other.tenantId, other.keyId, "stale", "h2", later)).kind).toBe("proceed");
  });
});
