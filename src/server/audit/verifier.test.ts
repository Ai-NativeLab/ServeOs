import { describe, it, expect } from "vitest";
import { sql, eq, asc } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { tenants } from "@/server/tenancy/schema";
import { branches } from "@/server/branches/schema";
import { users } from "@/server/auth/schema";
import { recordAuditEvent, type AuditContext } from "./service";
import { auditEvents, auditChainHeads } from "./schema";
import { entryHash, ZERO_HASH } from "./canonical";
import { verifyChain } from "./verifier";

let n = 0;
async function seedChain(len: number) {
  const [t] = await db.insert(tenants).values({
    slug: `verify-${n++}`, name: "T", country: "EG", vertical: "restaurant",
  }).returning();
  const ctx: AuditContext = {
    tenantId: t.id,
    fingerprint: { deviceId: null, deviceTokenHash: null, appVersion: null, ip: null, userAgent: null },
  };
  for (let i = 0; i < len; i++) {
    await withTenant(t.id, (tx) => recordAuditEvent(ctx, {
      action: "test.event", entityType: "test", entityId: `e${i}`, summary: "s", actorType: "system",
    }, tx));
  }
  return t.id;
}

describe("verifyChain", () => {
  it("returns ok for an untampered chain", async () => {
    const tenantId = await seedChain(3);
    const status = await verifyChain(tenantId);
    expect(status.ok).toBe(true);
    if (status.ok) expect(status.seq).toBe(3);
  });

  it("returns ok for an empty (never-written) chain", async () => {
    const tenantId = await seedChain(0);
    expect((await verifyChain(tenantId)).ok).toBe(true);
  });

  it("reports the first broken seq after a hand-corrupted row", async () => {
    const tenantId = await seedChain(4);
    // The trigger blocks UPDATE, so disable it to simulate a DB-admin tamper.
    await db.execute(sql`ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only`);
    try {
      await withTenant(tenantId, (tx) =>
        tx.execute(sql`UPDATE audit_events SET metadata = '{"tampered":true}'::jsonb WHERE seq = 2`));
    } finally {
      await db.execute(sql`ALTER TABLE audit_events ENABLE TRIGGER audit_events_append_only`);
    }

    const status = await verifyChain(tenantId);
    expect(status).toEqual({ ok: false, brokenSeq: 2 });
  });
});

/**
 * #170 — the hash used to cover nine of the row's fifteen columns. `summary`
 * (the text a person reads on /dashboard/audit), `branch_id`, `actor_type` and
 * `fingerprint` could be rewritten and `verifyChain` still answered "intact".
 *
 * Rows are now written under canonical form v2, which covers them. Rows that
 * predate it keep `hash_version = 1` and keep verifying under the old rule: a
 * chain re-hashed wholesale would be indistinguishable from one forged
 * wholesale, so history is left exactly as it was written.
 */

/** A tenant with two branches and two users, and `len` v2 rows attributed to the first of each. */
async function seedAttributedChain(len: number) {
  const [t] = await db.insert(tenants).values({
    slug: `verify-v2-${n++}`, name: "T", country: "EG", vertical: "restaurant",
  }).returning();
  const [branchA, branchB] = await withTenant(t.id, (tx) =>
    tx.insert(branches).values([{ tenantId: t.id, name: "A" }, { tenantId: t.id, name: "B" }]).returning());
  const [userA, userB] = await db.insert(users).values([
    { tenantId: t.id, name: "Ann" }, { tenantId: t.id, name: "Bob" },
  ]).returning();
  const ctx: AuditContext = {
    tenantId: t.id, branchId: branchA.id, actorUserId: userA.id,
    fingerprint: { deviceId: null, deviceTokenHash: null, appVersion: "1.4.0", ip: "10.0.0.7", userAgent: "pos/1.4" },
  };
  for (let i = 0; i < len; i++) {
    await withTenant(t.id, (tx) => recordAuditEvent(ctx, {
      action: "pos.refund", entityType: "order", entityId: `o${i}`, summary: `Refund ${i}`, metadata: { amount: "10.00" },
    }, tx));
  }
  return { tenantId: t.id, branchA: branchA.id, branchB: branchB.id, userA: userA.id, userB: userB.id, ctx };
}

/**
 * Appends rows the way they were written BEFORE the version column existed:
 * hashed over the nine v1 fields, with `hash_version` left to its column
 * default — which is exactly what the migration gives every existing row.
 */
async function appendLegacyRows(tenantId: string, count: number) {
  for (let i = 0; i < count; i++) {
    await withTenant(tenantId, async (tx) => {
      const [head] = await tx.select().from(auditChainHeads).where(eq(auditChainHeads.tenantId, tenantId));
      const seq = (head?.seq ?? 0) + 1;
      const prevHash = head?.headHash ?? ZERO_HASH;
      const createdAt = new Date();
      const row = {
        prevHash, seq, tenantId, actorUserId: null, action: "legacy.event", entityType: "test",
        entityId: `legacy-${seq}`, metadata: { n: seq }, createdAt: createdAt.toISOString(),
      };
      const hash = entryHash(row);
      await tx.insert(auditEvents).values({
        tenantId, actorType: "system", action: row.action, entityType: row.entityType, entityId: row.entityId,
        summary: "written before v2", metadata: row.metadata, seq, prevHash, entryHash: hash, createdAt,
      });
      await tx.insert(auditChainHeads).values({ tenantId, seq, headHash: hash, updatedAt: createdAt })
        .onConflictDoUpdate({ target: auditChainHeads.tenantId, set: { seq, headHash: hash, updatedAt: createdAt } });
    });
  }
}

/** Rewrites rows the way only a table owner can: with the append-only trigger disabled. */
async function tamper(tenantId: string, statement: ReturnType<typeof sql>) {
  await db.execute(sql`ALTER TABLE audit_events DISABLE TRIGGER audit_events_append_only`);
  try {
    await withTenant(tenantId, (tx) => tx.execute(statement));
  } finally {
    await db.execute(sql`ALTER TABLE audit_events ENABLE TRIGGER audit_events_append_only`);
  }
}

describe("verifyChain covers every column that says what happened, where and by whom (#170)", () => {
  it("writes new rows under the current canonical form", async () => {
    const { tenantId } = await seedAttributedChain(2);
    const rows = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    expect(rows.map((r) => r.hashVersion)).toEqual([2, 2]);
    expect(await verifyChain(tenantId)).toMatchObject({ ok: true, seq: 2 });
  });

  it("detects an edited summary — the text a person reads", async () => {
    const { tenantId } = await seedAttributedChain(4);
    await tamper(tenantId, sql`UPDATE audit_events SET summary = summary || ' [TAMPERED]' WHERE seq = 2`);
    expect(await verifyChain(tenantId)).toEqual({ ok: false, brokenSeq: 2 });
  });

  it("detects an action re-attributed to another branch, or to none", async () => {
    const a = await seedAttributedChain(4);
    await tamper(a.tenantId, sql`UPDATE audit_events SET branch_id = ${a.branchB} WHERE seq = 3`);
    expect(await verifyChain(a.tenantId)).toEqual({ ok: false, brokenSeq: 3 });

    const b = await seedAttributedChain(4);
    await tamper(b.tenantId, sql`UPDATE audit_events SET branch_id = NULL WHERE seq = 3`);
    expect(await verifyChain(b.tenantId)).toEqual({ ok: false, brokenSeq: 3 });
  });

  it("detects a user action relabelled as a system one", async () => {
    const { tenantId } = await seedAttributedChain(4);
    await tamper(tenantId, sql`UPDATE audit_events SET actor_type = 'system' WHERE seq = 2`);
    expect(await verifyChain(tenantId)).toEqual({ ok: false, brokenSeq: 2 });
  });

  it("detects a rewritten fingerprint", async () => {
    const { tenantId } = await seedAttributedChain(4);
    await tamper(tenantId, sql`UPDATE audit_events SET fingerprint = jsonb_set(fingerprint, '{ip}', '"6.6.6.6"') WHERE seq = 4`);
    expect(await verifyChain(tenantId)).toEqual({ ok: false, brokenSeq: 4 });
  });

  // Every covered column, one at a time: the four above plus the nine v1 already covered.
  it.each([
    ["summary", sql`summary = 'something else'`],
    ["branch_id", sql`branch_id = NULL`],
    ["actor_type", sql`actor_type = 'device'`],
    ["fingerprint", sql`fingerprint = '{}'::jsonb`],
    ["action", sql`action = 'pos.sale'`],
    ["entity_type", sql`entity_type = 'sale'`],
    ["entity_id", sql`entity_id = 'o999'`],
    ["metadata", sql`metadata = '{"amount":"0.01"}'::jsonb`],
    ["actor_user_id", sql`actor_user_id = NULL`],
    ["created_at", sql`created_at = created_at - interval '1 day'`],
    ["prev_hash", sql`prev_hash = repeat('0', 64)`],
    ["hash_version", sql`hash_version = 1`],
  ])("names the seq when %s is edited", async (_column, change) => {
    const { tenantId } = await seedAttributedChain(4);
    await tamper(tenantId, sql`UPDATE audit_events SET ${change} WHERE seq = 2`);
    expect(await verifyChain(tenantId)).toEqual({ ok: false, brokenSeq: 2 });
  });

  it("detects another user being blamed", async () => {
    const { tenantId, userB } = await seedAttributedChain(3);
    await tamper(tenantId, sql`UPDATE audit_events SET actor_user_id = ${userB} WHERE seq = 1`);
    expect(await verifyChain(tenantId)).toEqual({ ok: false, brokenSeq: 1 });
  });

  // The append-only trigger steps aside for foreign-key actions (so a tenant
  // can be deleted), and audit_events.branch_id is ON DELETE SET NULL. Deleting
  // a branch row outright therefore erases attribution WITHOUT touching the
  // trigger. The app only ever deactivates branches; the hash is what notices
  // if someone does it by hand.
  it("detects attribution erased by hard-deleting the branch, which the trigger does not see", async () => {
    const { tenantId, branchA } = await seedAttributedChain(3);
    await withTenant(tenantId, (tx) => tx.delete(branches).where(eq(branches.id, branchA)));
    const rows = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    expect(rows.every((r) => r.branchId === null)).toBe(true);
    expect(await verifyChain(tenantId)).toEqual({ ok: false, brokenSeq: 1 });
  });
});

describe("verifyChain across canonical versions (#170)", () => {
  it("verifies rows written before v2 under the rule they were written with", async () => {
    const tenantId = await seedChain(0);
    await appendLegacyRows(tenantId, 3);
    const rows = await withTenant(tenantId, (tx) => tx.select().from(auditEvents));
    expect(rows.map((r) => r.hashVersion)).toEqual([1, 1, 1]);
    expect(await verifyChain(tenantId)).toMatchObject({ ok: true, seq: 3 });
  });

  it("verifies a chain that crosses from legacy rows into current ones", async () => {
    const tenantId = await seedChain(0);
    await appendLegacyRows(tenantId, 2);
    const ctx: AuditContext = {
      tenantId, fingerprint: { deviceId: null, deviceTokenHash: null, appVersion: null, ip: null, userAgent: null },
    };
    for (const i of [1, 2]) {
      await withTenant(tenantId, (tx) => recordAuditEvent(ctx, {
        action: "test.event", entityType: "test", entityId: `new-${i}`, summary: "after the cut-over",
      }, tx));
    }
    const rows = await withTenant(tenantId, (tx) => tx.select().from(auditEvents).orderBy(asc(auditEvents.seq)));
    expect(rows.map((r) => r.hashVersion)).toEqual([1, 1, 2, 2]);
    expect(await verifyChain(tenantId)).toMatchObject({ ok: true, seq: 4 });
  });

  it("still detects tampering with a legacy row in a field its rule covers", async () => {
    const tenantId = await seedChain(0);
    await appendLegacyRows(tenantId, 3);
    await tamper(tenantId, sql`UPDATE audit_events SET action = 'legacy.forged' WHERE seq = 2`);
    expect(await verifyChain(tenantId)).toEqual({ ok: false, brokenSeq: 2 });
  });

  // During a deploy the previous build keeps serving for a moment and writes
  // v1 rows behind the new build's v2 ones. That is an honest chain.
  it("accepts a legacy-form row written after a current one, as a not-yet-upgraded build does mid-deploy", async () => {
    const tenantId = await seedChain(2); // two v2 rows
    await appendLegacyRows(tenantId, 1); // correctly linked and correctly hashed under v1
    expect(await verifyChain(tenantId)).toMatchObject({ ok: true, seq: 3 });
    // …and it is still tamper-evident in what v1 covers.
    await tamper(tenantId, sql`UPDATE audit_events SET action = 'forged' WHERE seq = 3`);
    expect(await verifyChain(tenantId)).toEqual({ ok: false, brokenSeq: 3 });
  });

  it("does not let a current row shed its coverage by being relabelled legacy", async () => {
    const { tenantId } = await seedAttributedChain(3);
    await tamper(tenantId, sql`UPDATE audit_events SET summary = 'rewritten', hash_version = 1 WHERE seq = 2`);
    expect(await verifyChain(tenantId)).toEqual({ ok: false, brokenSeq: 2 });
  });

  it("refuses a row claiming a version this code does not know", async () => {
    const tenantId = await seedChain(3);
    await tamper(tenantId, sql`UPDATE audit_events SET hash_version = 3 WHERE seq = 2`);
    expect(await verifyChain(tenantId)).toEqual({ ok: false, brokenSeq: 2 });
  });
});
