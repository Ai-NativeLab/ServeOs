import { describe, it, expect } from "vitest";
import { and, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { auditEvents } from "@/server/audit/schema";
import { reprintReceipt } from "@/server/pos/sales-history";
import { placeOrder, getOrder, getOrderByToken } from "./service";
import { addOrderNote, listOrderNotes, countOrderNotes } from "./notes";
import { OrderNotFoundError, OrderNoteInvalidError } from "./errors";
import { seedOrderingTenant, seedStaffUser, type OrderingFixture } from "./test-helpers";

async function place(f: OrderingFixture) {
  return placeOrder(f.tenantId, {
    branchId: f.branchId, fulfillmentType: "pickup", customerName: "A", customerPhone: "01012345678",
    notes: "no onions please",
    lines: [{ productId: f.productId, quantity: 1, selectedOptionIds: [] }],
  });
}

describe("staff notes on an order", () => {
  it("keeps several notes, oldest first, each with its author and time", async () => {
    const f = await seedOrderingTenant("note-1");
    const managerId = await seedStaffUser(f.tenantId, "manager", "Mona Manager");
    const o = await place(f);

    const first = await addOrderNote(f.tenantId, o.orderId, { body: "  Customer asked us to call before delivery  " }, { actorUserId: f.userId });
    await addOrderNote(f.tenantId, o.orderId, { body: "Called — no answer" }, { actorUserId: managerId });

    const notes = await listOrderNotes(f.tenantId, o.orderId);
    expect(notes.map((n) => [n.authorName, n.body])).toEqual([
      ["Staff", "Customer asked us to call before delivery"],
      ["Mona Manager", "Called — no answer"],
    ]);
    expect(notes[0].id).toBe(first.id);
    expect(notes[0].authorUserId).toBe(f.userId);
    expect(notes[0].createdAt).toBeInstanceOf(Date);
    expect(notes[0].createdAt.getTime()).toBeLessThanOrEqual(notes[1].createdAt.getTime());
  });

  it("refuses an empty note and one over 2000 characters", async () => {
    const f = await seedOrderingTenant("note-2");
    const o = await place(f);
    await expect(addOrderNote(f.tenantId, o.orderId, { body: "   " }, { actorUserId: f.userId })).rejects.toBeInstanceOf(OrderNoteInvalidError);
    await expect(addOrderNote(f.tenantId, o.orderId, { body: "x".repeat(2001) }, { actorUserId: f.userId })).rejects.toBeInstanceOf(OrderNoteInvalidError);
    expect(await listOrderNotes(f.tenantId, o.orderId)).toEqual([]);
  });

  it("refuses a note on an unknown order, or on another tenant's order", async () => {
    const a = await seedOrderingTenant("note-3a");
    const b = await seedOrderingTenant("note-3b");
    const theirs = await place(b);
    await expect(addOrderNote(a.tenantId, theirs.orderId, { body: "x" }, { actorUserId: a.userId })).rejects.toBeInstanceOf(OrderNotFoundError);
    expect(await listOrderNotes(b.tenantId, theirs.orderId)).toEqual([]);
  });

  it("refuses an author who is not a user of this tenant", async () => {
    const a = await seedOrderingTenant("note-4a");
    const b = await seedOrderingTenant("note-4b");
    const o = await place(a);
    await expect(addOrderNote(a.tenantId, o.orderId, { body: "x" }, { actorUserId: b.userId })).rejects.toBeInstanceOf(OrderNoteInvalidError);
  });

  it("records an audit event that names the note but never repeats its text", async () => {
    const f = await seedOrderingTenant("note-5");
    const o = await place(f);
    const note = await addOrderNote(f.tenantId, o.orderId, { body: "Regular customer, VIP" }, { actorUserId: f.userId });
    const [event] = await withTenant(f.tenantId, (tx) => tx.select().from(auditEvents)
      .where(and(eq(auditEvents.entityId, o.orderId), eq(auditEvents.action, "order.note_added"))));
    expect(event.actorUserId).toBe(f.userId);
    expect(event.metadata).toMatchObject({ noteId: note.id, length: 21 });
    expect(JSON.stringify(event)).not.toContain("VIP");
  });

  it("counts notes per order for a list page", async () => {
    const f = await seedOrderingTenant("note-6");
    const a = await place(f);
    const b = await place(f);
    await addOrderNote(f.tenantId, a.orderId, { body: "one" }, { actorUserId: f.userId });
    await addOrderNote(f.tenantId, a.orderId, { body: "two" }, { actorUserId: f.userId });
    const counts = await countOrderNotes(f.tenantId, [a.orderId, b.orderId]);
    expect(counts.get(a.orderId)).toBe(2);
    expect(counts.get(b.orderId)).toBeUndefined();
    expect((await countOrderNotes(f.tenantId, [])).size).toBe(0);
  });

  it("never reaches the customer: not in the order-by-token payload, the order detail row, or the receipt", async () => {
    const f = await seedOrderingTenant("note-7");
    const o = await place(f);
    await addOrderNote(f.tenantId, o.orderId, { body: "STAFF-ONLY-MARKER do not tell the customer" }, { actorUserId: f.userId });

    // What the storefront status page and its polling endpoint are built from.
    const customerView = JSON.stringify(await getOrderByToken(f.tenantId, o.statusToken));
    expect(customerView).not.toContain("STAFF-ONLY-MARKER");
    expect(customerView).toContain("no onions please"); // the customer's OWN note is still theirs

    // The order row itself carries no staff note.
    expect(JSON.stringify(await getOrder(f.tenantId, o.orderId))).not.toContain("STAFF-ONLY-MARKER");

    // What a receipt (re)print is built from.
    expect(JSON.stringify(await reprintReceipt(f.tenantId, o.orderId))).not.toContain("STAFF-ONLY-MARKER");
  });
});
