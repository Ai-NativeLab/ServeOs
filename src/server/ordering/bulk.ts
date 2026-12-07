import { inArray } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { DomainError } from "@/shared/errors";
import type { AuditFingerprint } from "@/server/audit/service";
import { orders, type OrderStatus } from "./schema";
import { transitionStatus } from "./service";
import { BulkLimitExceededError, OrderNotFoundError, PosSaleNotReversibleHereError } from "./errors";

/**
 * Bulk status change (G7, spec §6).
 *
 * NOT a bulk UPDATE. Each order is one call to `transitionStatus`, in its own
 * transaction, so every order gets exactly what a single click gives it: the
 * state machine, the prescription and unverified-payment gates, restock on
 * cancel/reject, the WhatsApp status message, its own status event, its own
 * audit event and its own realtime publish. Whatever `transitionStatus` grows
 * later, this inherits without being touched.
 *
 * This function writes nothing itself, which is why it emits no audit event of
 * its own: N orders changed is N `order.status_changed` events, and a
 * "bulk action" event on top would describe the click, not a change.
 */

export const BULK_TRANSITION_LIMIT = 100;

export type BulkTransitionResult = {
  succeeded: { orderId: string; orderNumber: number }[];
  refused: { orderId: string; orderNumber: number | null; code: string; message: string }[];
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function bulkTransitionStatus(
  tenantId: string,
  orderIds: string[],
  to: OrderStatus,
  userId: string,
  reason?: string,
  audit?: { fingerprint: AuditFingerprint },
  locale: "en" | "ar" = "en",
): Promise<BulkTransitionResult> {
  const ids = [...new Set(orderIds)];
  // Refused outright rather than truncated: silently processing the first 100
  // of 140 would leave the user believing 40 orders moved that did not.
  if (ids.length > BULK_TRANSITION_LIMIT) throw new BulkLimitExceededError(BULK_TRANSITION_LIMIT, ids.length);

  // Order numbers for the result — a refusal that names an order by uuid is no
  // use to the person reading it. Read once, up front; RLS scopes it, so an id
  // from another tenant is simply absent here and "not found" below.
  const valid = ids.filter((id) => UUID.test(id));
  const known = valid.length > 0
    ? await withTenant(tenantId, (tx) =>
        tx.select({ id: orders.id, orderNumber: orders.orderNumber, channel: orders.channel }).from(orders).where(inArray(orders.id, valid)))
    : [];
  const numberById = new Map(known.map((o) => [o.id, o.orderNumber]));
  // A POS sale is never part of a bulk change, whatever the target: it sits in
  // `pending` forever, so "select all → cancel" would void till sales with no
  // tender reversal, and "→ confirm" would push them into a kitchen flow they
  // are not in. The list does not offer them for selection; this is the rule.
  const posSales = new Set(known.filter((o) => o.channel === "pos").map((o) => o.id));

  const result: BulkTransitionResult = { succeeded: [], refused: [] };
  for (const orderId of ids) {
    const orderNumber = numberById.get(orderId) ?? null;
    try {
      // A malformed id never reaches SQL (a uuid cast error would abort the
      // statement); it is the same answer as an unknown one.
      if (orderNumber === null) throw new OrderNotFoundError();
      if (posSales.has(orderId)) throw new PosSaleNotReversibleHereError();
      await transitionStatus(tenantId, orderId, to, userId, reason, audit);
      result.succeeded.push({ orderId, orderNumber });
    } catch (e) {
      if (e instanceof DomainError) {
        result.refused.push({ orderId, orderNumber, code: e.code, message: e.messageFor(locale) });
      } else {
        // Not a business refusal — a bug or a lost connection. It is still
        // reported against THIS order and the loop goes on: one poisoned order
        // must not hide what happened to the other ninety-nine, each of which
        // has already committed or will commit on its own.
        console.error("bulkTransitionStatus: unexpected error", { orderId, to, error: e });
        result.refused.push({
          orderId, orderNumber, code: "unexpected_error",
          message: locale === "ar" ? "حدث خطأ غير متوقع — حاول مرة أخرى" : "Something went wrong — try this order again",
        });
      }
    }
  }
  return result;
}
