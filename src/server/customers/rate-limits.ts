import { createHash } from "node:crypto";
import { and, count, eq, gt, isNull, sql, type SQL } from "drizzle-orm";
import type { Tx } from "@/db/with-tenant";
import { customerRateEvents } from "./schema";

/**
 * The limits on what a storefront visitor can make the store do (R7): create
 * accounts, send email, send codes, guess passwords.
 *
 * Every limit counts rows in `customer_rate_events`. A caller asks
 * `isWithinLimits`, and if allowed records the attempt with `recordRateEvent`
 * IN THE SAME TRANSACTION, under `lockRateLimits` — so concurrent requests
 * cannot each see "under the limit" and all get through. The row is written
 * before anything is sent and stays whether or not the send succeeds.
 *
 * Three ways to count, because abuse comes from three directions:
 *   - by TARGET (an email address, a phone number) across all accounts and
 *     client addresses — what protects a victim's inbox or handset;
 *   - by CLIENT ADDRESS across all targets — what stops one visitor working
 *     through a list;
 *   - by ACCOUNT — what stops a signed-in customer hammering one button.
 *
 * A request with NO client address is not exempt from the address rule, and
 * is not thrown into one bucket shared by every such request either (a bucket
 * anyone could fill to lock everyone else out): it gets a small allowance
 * keyed by its target.
 */

export type RateKind = "registration" | "email_verification" | "password_reset" | "phone_code" | "login_failed" | "coupon_check"
  | "missed_order_capture" | "missed_order_store" | "checkout_phone_code" | "checkout_phone_code_store"
  | "checkout_phone_code_token" | "checkout_phone_code_session" | "checkout_phone_code_session_phone" | "checkout_phone_code_pair"
  | "checkout_token_use";

export type RateRule = {
  by: "target" | "ip" | "customer";
  windowMs: number;
  max: number;
  /** For `by: "ip"`: the per-target allowance when the request has no client address. */
  maxWithoutAddress?: number;
};

export type RateSubject = {
  tenantId: string;
  kind: RateKind;
  /** The client address the proxy reported, or null when it reported none. */
  ip: string | null;
  /** The email address or normalised phone number the attempt is aimed at. */
  target: string | null;
  customerId: string | null;
  now: Date;
};

/** sha256 of the trimmed, lower-cased target — the only form the ledger keeps. */
export function hashTarget(target: string): string {
  return createHash("sha256").update(target.trim().toLowerCase()).digest("hex");
}

/** Serialises limit checks for one store until the transaction ends. */
export async function lockRateLimits(tx: Tx, tenantId: string): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`customer_rate_limits:${tenantId}`}, 0))`);
}

/** Whether one more attempt like `subject` stays inside every rule. */
export async function isWithinLimits(tx: Tx, subject: RateSubject, rules: RateRule[]): Promise<boolean> {
  const targetHash = subject.target === null ? null : hashTarget(subject.target);
  const sameTarget = targetHash === null ? null : eq(customerRateEvents.targetHash, targetHash);

  for (const rule of rules) {
    let scope: SQL | null;
    let max = rule.max;
    if (rule.by === "target") {
      scope = sameTarget;
    } else if (rule.by === "customer") {
      scope = subject.customerId === null ? null : eq(customerRateEvents.customerId, subject.customerId);
    } else if (subject.ip !== null) {
      scope = eq(customerRateEvents.ip, subject.ip);
    } else {
      scope = sameTarget === null ? isNull(customerRateEvents.ip) : and(isNull(customerRateEvents.ip), sameTarget) ?? null;
      max = rule.maxWithoutAddress ?? rule.max;
    }
    // A rule with nothing to key on (no target, no account) has nothing to count.
    if (scope === null) continue;

    const [row] = await tx.select({ n: count() }).from(customerRateEvents).where(and(
      eq(customerRateEvents.tenantId, subject.tenantId),
      eq(customerRateEvents.kind, subject.kind),
      gt(customerRateEvents.createdAt, new Date(subject.now.getTime() - rule.windowMs)),
      scope,
    ));
    if ((row?.n ?? 0) >= max) return false;
  }
  return true;
}

/** Counts this attempt toward every future check. */
export async function recordRateEvent(tx: Tx, subject: RateSubject): Promise<void> {
  await tx.insert(customerRateEvents).values({
    tenantId: subject.tenantId,
    kind: subject.kind,
    ip: subject.ip,
    targetHash: subject.target === null ? null : hashTarget(subject.target),
    customerId: subject.customerId,
    createdAt: subject.now,
  });
}

/** When this account last made an attempt of this kind — for a resend pause. */
export async function lastAttemptAt(tx: Tx, customerId: string, kind: RateKind): Promise<Date | null> {
  const [row] = await tx.select({ at: sql<Date | null>`max(${customerRateEvents.createdAt})` }).from(customerRateEvents)
    .where(and(eq(customerRateEvents.customerId, customerId), eq(customerRateEvents.kind, kind)));
  return row?.at ? new Date(row.at) : null;
}
