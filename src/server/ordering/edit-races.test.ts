import { describe, it, expect } from "vitest";
import { eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { createProduct, updateProduct } from "@/server/catalog/service";
import { enqueueFiscalDocument } from "@/server/fiscal/enqueue";
import { placeOrder, getOrder, markPaid, transitionStatus, confirmOrderPayment } from "./service";
import { orders } from "./schema";
import { editOrder } from "./edit";
import { seedOrderingTenant, type OrderingFixture } from "./test-helpers";

/**
 * #227 review: an edit racing the other writers of an order. Each test holds
 * one side's transaction open at a known point and starts the other, so the
 * interleaving is forced rather than hoped for.
 */

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}
const settledWithin = (p: Promise<unknown>, ms: number) =>
  Promise.race([p.then(() => true, () => true), new Promise<boolean>((r) => setTimeout(() => r(false), ms))]);

async function place(f: OrderingFixture) {
  return placeOrder(f.tenantId, {
    branchId: f.branchId, fulfillmentType: "pickup", customerName: "A", customerPhone: "01012345678",
    lines: [{ productId: f.productId, quantity: 1, selectedOptionIds: [] }],
  });
}

/** A same-total swap — the one items edit a PAID order (the only one that can be invoiced) still allows. */
async function swapSetup(slug: string) {
  const f = await seedOrderingTenant(slug);
  const tea = await createProduct(f.tenantId, { nameEn: "Tea", nameAr: "شاي", basePrice: "50.00", categoryId: f.categoryId });
  await updateProduct(f.tenantId, tea.id, { isPublished: true });
  const o = await place(f);
  await markPaid(f.tenantId, o.orderId, f.userId);
  const line = (await getOrder(f.tenantId, o.orderId)).items[0].id;
  const swap = { lines: [{ orderItemId: line, quantity: 0 }], addLines: [{ productId: tea.id, quantity: 2, selectedOptionIds: [] as string[] }] };
  return { f, o, swap };
}

describe("an edit racing a fiscal document", () => {
  it("an e-invoice being issued holds the order: the edit waits, then refuses because the document lists the old lines", async () => {
    const { f, o, swap } = await swapSetup("race-fiscal-1");
    const enqueued = deferred();
    const commit = deferred();
    const issuing = withTenant(f.tenantId, async (tx) => {
      await enqueueFiscalDocument({ tenantId: f.tenantId }, { docType: "e_invoice", orderId: o.orderId }, tx);
      enqueued.resolve();
      await commit.promise;
    });
    await enqueued.promise;

    const edit = editOrder(f.tenantId, o.orderId, swap, { actorUserId: f.userId });
    expect(await settledWithin(edit, 400)).toBe(false); // blocked on the order row

    commit.resolve();
    await issuing;
    await expect(edit).rejects.toMatchObject({ code: "order_not_editable", reason: "fiscal_issued" });
    expect((await getOrder(f.tenantId, o.orderId)).items.map((i) => i.nameEn)).toEqual(["Pizza"]);
  });

  it("an edit in progress holds the order: the document is queued only after it commits, so it is built from the new lines", async () => {
    const { f, o } = await swapSetup("race-fiscal-2");
    const locked = deferred();
    const commit = deferred();
    // Stands in for an edit between its row lock and its commit.
    const editing = withTenant(f.tenantId, async (tx) => {
      await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, o.orderId)).for("update");
      locked.resolve();
      await commit.promise;
    });
    await locked.promise;

    const issue = enqueueFiscalDocument({ tenantId: f.tenantId }, { docType: "e_invoice", orderId: o.orderId });
    expect(await settledWithin(issue, 400)).toBe(false);
    commit.resolve();
    await editing;
    await issue;
  });
});

/**
 * Real service calls, forced into an order: a third transaction holds the
 * order row FOR SHARE, which both an edit (FOR UPDATE) and a status or payment
 * change (UPDATE) queue behind. The first to queue is the first through once
 * it lets go — so "A then B" is a fact of the test, not a timing accident.
 */
async function waitersOn(n: number) {
  const { pool } = await import("@/db/client");
  for (let i = 0; i < 200; i++) {
    const { rows } = await pool.query<{ c: string }>(
      `select count(*) as c from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and wait_event in ('transactionid', 'tuple')`,
    );
    if (Number(rows[0].c) >= n) return;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`expected ${n} transaction(s) waiting on a lock`);
}

async function inOrder(tenantId: string, orderId: string, first: () => Promise<unknown>, second: () => Promise<unknown>) {
  const held = deferred();
  const release = deferred();
  const gate = withTenant(tenantId, async (tx) => {
    await tx.select({ id: orders.id }).from(orders).where(eq(orders.id, orderId)).for("share");
    held.resolve();
    await release.promise;
  });
  await held.promise;
  const a = first().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e }));
  await waitersOn(1);
  const b = second().then((v) => ({ ok: true as const, v }), (e: unknown) => ({ ok: false as const, e }));
  await waitersOn(2);
  release.resolve();
  await gate;
  return [await a, await b] as const;
}

describe("an edit racing a status change", () => {
  it("confirmed first: the edit then sees the confirmed order and refuses the item change", async () => {
    const f = await seedOrderingTenant("race-status-1");
    const o = await place(f);
    const line = (await getOrder(f.tenantId, o.orderId)).items[0].id;
    const [confirm, edit] = await inOrder(f.tenantId, o.orderId,
      () => transitionStatus(f.tenantId, o.orderId, "confirmed", f.userId),
      () => editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 3 }] }, { actorUserId: f.userId }));
    expect(confirm.ok).toBe(true);
    expect(edit).toMatchObject({ ok: false, e: { code: "order_not_editable", reason: "status_content" } });
    const after = await getOrder(f.tenantId, o.orderId);
    expect([after.status, after.items[0].quantity, after.total]).toEqual(["confirmed", 1, "114.00"]);
  });

  it("edit first: the confirmation lands on the edited order", async () => {
    const f = await seedOrderingTenant("race-status-2");
    const o = await place(f);
    const line = (await getOrder(f.tenantId, o.orderId)).items[0].id;
    const [edit, confirm] = await inOrder(f.tenantId, o.orderId,
      () => editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 3 }] }, { actorUserId: f.userId }),
      () => transitionStatus(f.tenantId, o.orderId, "confirmed", f.userId));
    expect([edit.ok, confirm.ok]).toEqual([true, true]);
    const after = await getOrder(f.tenantId, o.orderId);
    expect([after.status, after.items[0].quantity, after.total]).toEqual(["confirmed", 3, "342.00"]);
  });
});

describe("an edit racing a payment confirmation", () => {
  async function unverified(slug: string) {
    const f = await seedOrderingTenant(slug);
    const { upsertOfflineMethod } = await import("@/server/payments/offline/methods");
    await upsertOfflineMethod(f.tenantId, { type: "vodafone_cash", label: "Vodafone Cash", enabled: true, payToDetail: "01000000000" });
    const o = await placeOrder(f.tenantId, {
      branchId: f.branchId, fulfillmentType: "pickup", customerName: "A", customerPhone: "01012345678",
      paymentMethod: "vodafone_cash", paymentReference: "VF-1", lines: [{ productId: f.productId, quantity: 1, selectedOptionIds: [] }],
    });
    return { f, o, line: (await getOrder(f.tenantId, o.orderId)).items[0].id };
  }

  it("payment confirmed first: an edit that would change the total is then refused", async () => {
    const { f, o, line } = await unverified("race-pay-1");
    const [pay, edit] = await inOrder(f.tenantId, o.orderId,
      () => confirmOrderPayment(f.tenantId, o.orderId, f.userId),
      () => editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 2 }] }, { actorUserId: f.userId }));
    expect(pay.ok).toBe(true);
    expect(edit).toMatchObject({ ok: false, e: { reason: "payment_confirmed" } });
    const after = await getOrder(f.tenantId, o.orderId);
    expect([after.paymentStatus, after.total]).toEqual(["paid", "114.00"]);
  });

  it("edit first: the confirmation is refused as needing re-verification, not confirmed against the old amount", async () => {
    const { f, o, line } = await unverified("race-pay-2");
    const [edit, pay] = await inOrder(f.tenantId, o.orderId,
      () => editOrder(f.tenantId, o.orderId, { lines: [{ orderItemId: line, quantity: 2 }] }, { actorUserId: f.userId }),
      () => confirmOrderPayment(f.tenantId, o.orderId, f.userId));
    expect(edit.ok).toBe(true);
    expect(pay).toMatchObject({ ok: false, e: { code: "payment_needs_reverification" } });
    const after = await getOrder(f.tenantId, o.orderId);
    expect([after.paymentStatus, after.total, after.paymentProofTotal]).toEqual(["pending_verification", "228.00", "114.00"]);
  });
});
