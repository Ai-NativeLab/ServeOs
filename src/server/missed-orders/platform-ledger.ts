import { createHash } from "node:crypto";
import { and, count, eq, gt, lt, sql } from "drizzle-orm";
import { db } from "@/db/client";
import type { Tx } from "@/db/with-tenant";
import { platformRateEvents } from "./schema";

/**
 * Limits that must hold across EVERY store (missed-orders review), which the
 * per-store, row-level-secured customer rate ledger cannot see: captures per
 * client address, follow-ups per WhatsApp number. Keeps a sha256 of the key,
 * the kind and the time — nothing a store owns.
 */
export type PlatformRateKind = "missed_capture_ip" | "missed_follow_up_number";

export const hashPlatformKey = (key: string) => createHash("sha256").update(key.trim().toLowerCase()).digest("hex");

/**
 * If fewer than `max` events of this kind and key happened in the window,
 * records one and answers true; otherwise records nothing and answers false.
 * Serialised per key, on the caller's transaction (or its own).
 */
export async function claimPlatformSlot(
  kind: PlatformRateKind, key: string, rule: { windowMs: number; max: number }, now = new Date(), tx?: Tx,
): Promise<boolean> {
  const run = async (t: Tx) => {
    const keyHash = hashPlatformKey(key);
    await t.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`platform_rate:${kind}:${keyHash}`}, 0))`);
    const [row] = await t.select({ n: count() }).from(platformRateEvents).where(and(
      eq(platformRateEvents.kind, kind), eq(platformRateEvents.keyHash, keyHash),
      gt(platformRateEvents.createdAt, new Date(now.getTime() - rule.windowMs)),
    ));
    if ((row?.n ?? 0) >= rule.max) return false;
    await t.insert(platformRateEvents).values({ kind, keyHash, createdAt: now });
    return true;
  };
  return tx ? run(tx) : db.transaction(run);
}

/** Drops ledger rows older than two days; no rule looks back further. */
export async function purgePlatformRateEvents(now = new Date()): Promise<number> {
  const gone = await db.delete(platformRateEvents)
    .where(lt(platformRateEvents.createdAt, new Date(now.getTime() - 2 * 24 * 60 * 60 * 1000)))
    .returning({ id: platformRateEvents.id });
  return gone.length;
}
