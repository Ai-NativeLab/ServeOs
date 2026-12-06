import { and, eq, gt, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { auditLogs } from "./audit.schema";

/** How long one cause stays quiet after it has been raised. */
export const ALERT_QUIET_MS = 60 * 60_000;

/**
 * Tells the PLATFORM — not a merchant — that something it runs is failing.
 *
 * An alert is a row in `audit_logs` (the table the admin console's activity
 * list reads) with action `alert.<key>` and the cause as its target, plus one
 * `console.error` line for whatever watches the runtime logs. The same key and
 * cause are raised at most once an hour, platform-wide: a provider outage
 * that fails ten thousand sends is one problem, and should read as one.
 *
 * `cause` must be safe to show an operator: a provider's status line, never a
 * recipient, a token or a raw response. Returns whether an alert was raised.
 */
export async function raisePlatformAlert(input: {
  key: string;
  cause: string;
  tenantId?: string | null;
  metadata?: Record<string, unknown>;
  now?: Date;
}): Promise<boolean> {
  const now = input.now ?? new Date();
  const action = `alert.${input.key}`;
  const raised = await db.transaction(async (tx) => {
    // Check-then-insert, serialised per (key, cause) so simultaneous failures raise one alert.
    await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${`platform_alert:${action}:${input.cause}`}, 0))`);
    const [recent] = await tx.select({ id: auditLogs.id }).from(auditLogs)
      .where(and(
        eq(auditLogs.action, action), eq(auditLogs.target, input.cause),
        gt(auditLogs.createdAt, new Date(now.getTime() - ALERT_QUIET_MS)),
      ))
      .limit(1);
    if (recent) return false;
    await tx.insert(auditLogs).values({
      tenantId: input.tenantId ?? null, action, target: input.cause, metadata: input.metadata ?? {}, createdAt: now,
    });
    return true;
  });
  if (raised) console.error(`[alert] ${input.key}: ${input.cause}`);
  return raised;
}
