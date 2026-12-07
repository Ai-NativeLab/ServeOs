import { and, asc, eq, inArray, sql } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { orders, orderNotes, type OrderNote } from "./schema";
import { OrderNotFoundError, OrderNoteInvalidError } from "./errors";

/**
 * Staff-only notes on an order (G7, spec §4 and §7).
 *
 * THE ONE RULE: a note never reaches the customer. Nothing in this file is
 * imported by a storefront route, a receipt builder, a print page or the
 * export, and `order_notes` is its own table precisely so that no query which
 * already selects an order can pick a note up by accident. `notes.test.ts`
 * pins the customer-facing payloads. If you are adding a reader of this table,
 * it must be a dashboard surface gated by `orders:manage`.
 */

export const ORDER_NOTE_MAX_LENGTH = 2000;

/** Who is acting. The id is the signed-in dashboard user — always a real row. */
export type OrderActor = {
  actorUserId: string;
  fingerprint?: AuditFingerprint;
  roleKey?: string | null;
};

export async function addOrderNote(
  tenantId: string, orderId: string, input: { body: string }, actor: OrderActor,
): Promise<OrderNote> {
  const body = input.body.trim();
  if (!body) throw new OrderNoteInvalidError("empty");
  if (body.length > ORDER_NOTE_MAX_LENGTH) throw new OrderNoteInvalidError("too_long");

  // BEFORE the tenant transaction opens: `users` is read through the global
  // `db`, i.e. a second pool connection. Taking it while `withTenant` holds its
  // own is the one-request-two-connections deadlock shape (see the tenant-lock
  // design spec). The name is snapshotted so the note still reads after its
  // author is deactivated or deleted.
  const [author] = await db.select({ id: users.id, name: users.name }).from(users)
    .where(and(eq(users.id, actor.actorUserId), eq(users.tenantId, tenantId))).limit(1);
  if (!author) throw new OrderNoteInvalidError("unknown_author");

  return withTenant(tenantId, async (tx) => {
    const [order] = await tx.select({ id: orders.id, branchId: orders.branchId, orderNumber: orders.orderNumber })
      .from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw new OrderNotFoundError();

    const [note] = await tx.insert(orderNotes)
      .values({ tenantId, orderId, authorUserId: author.id, authorName: author.name, body })
      .returning();

    await recordAuditEvent(
      { tenantId, branchId: order.branchId, actorUserId: author.id, fingerprint: actor.fingerprint ?? emptyFingerprint() },
      {
        action: "order.note_added", entityType: "order", entityId: orderId,
        summary: `Staff note added to order #${order.orderNumber}`,
        // That a note was written, and how long — never the text. The audit
        // chain is append-only and outlives the order; a second copy of what
        // staff wrote about a customer does not belong in it.
        metadata: { noteId: note.id, length: body.length, roleKey: actor.roleKey ?? null },
        actorType: "user",
      },
      tx,
    );
    return note;
  });
}

/** An order's notes, oldest first — a handover reads top to bottom. */
export async function listOrderNotes(tenantId: string, orderId: string): Promise<OrderNote[]> {
  return withTenant(tenantId, (tx) =>
    tx.select().from(orderNotes).where(eq(orderNotes.orderId, orderId)).orderBy(asc(orderNotes.createdAt), asc(orderNotes.id)));
}

/** How many notes each of these orders has. Orders with none are absent. */
export async function countOrderNotes(tenantId: string, orderIds: string[]): Promise<Map<string, number>> {
  if (orderIds.length === 0) return new Map();
  const rows = await withTenant(tenantId, (tx) =>
    tx.select({ orderId: orderNotes.orderId, c: sql<number>`COUNT(*)` }).from(orderNotes)
      .where(inArray(orderNotes.orderId, orderIds)).groupBy(orderNotes.orderId));
  return new Map(rows.map((r) => [r.orderId, Number(r.c)]));
}
