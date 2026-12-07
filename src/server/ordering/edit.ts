import { and, asc, eq, ne } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant, type Tx } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { getTenantById } from "@/server/tenancy";
import { getCheckoutPricing, getAllowNegativeStock } from "@/server/tenancy/settings";
import { getCapabilities, type VerticalId } from "@/server/verticals";
import { deliveryAreas } from "@/server/branches/schema";
import { etaSubmissions } from "@/server/fiscal/schema";
import { deductForOrderLine, reverseOrderDeductions } from "@/server/inventory/service";
import { computeLineTotal, computeOrderTotals } from "@/lib/order-totals";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { publishTenantEvent } from "@/server/realtime/publish";
import { enqueueOrderEditedUpdate } from "@/server/whatsapp/status-updates";
import {
  orders, orderItems, orderStatusEvents, orderEditEvents,
  type Order, type OrderItem, type OrderDetail, type OrderEditEvent, type OrderEditSnapshot, type FulfillmentType,
} from "./schema";
import type { PlaceOrderLine } from "./service";
import { money } from "./money";
import { assertLineInStock, refusesOutOfStock, resolveCatalogLine } from "./line-resolution";
import { orderLevelDiscount, tradeDiscountFor } from "./trade-discount";
import {
  AreaNotDeliverableError, OrderEditConflictError, OrderNotEditableError, OrderNotFoundError, OrderValidationError,
  type OrderEditRefusal,
} from "./errors";
import type { OrderActor } from "./notes";

/**
 * Editing an order after it was placed (G7).
 *
 * The rules — which statuses, what is frozen by a payment or a tax document,
 * how money and stock are recomputed — are decided in
 * docs/moai/specs/2026-12-07-order-operations-design.md §8. Read that first;
 * the comments here say how, the spec says why.
 */

export type OrderEditPatch = {
  /** Existing lines whose quantity changes. `quantity: 0` removes the line.
   *  A line not listed is left exactly as it is. */
  lines?: { orderItemId: string; quantity: number }[];
  /** New lines, resolved and priced against the live catalog. */
  addLines?: PlaceOrderLine[];
  fulfillmentType?: FulfillmentType;
  /** Delivery only. Must be an active area of the order's own branch. */
  areaId?: string | null;
  /** Delivery only. Ignored (cleared) for pickup. */
  addressText?: string | null;
  /** The CUSTOMER's note — not a staff note (those are `addOrderNote`). Empty clears it. */
  notes?: string | null;
  /**
   * The order's `updatedAt` (ISO) when the edit screen loaded it. When given,
   * an order that has changed since — another edit, a status change, a
   * payment — refuses the save with `OrderEditConflictError` and the fresh
   * order, rather than overwrite a change the editor never saw. The screen
   * always sends it.
   */
  expectedUpdatedAt?: string;
};

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_TEXT_LENGTH = 1000;

export type OrderEditResult = { order: OrderDetail; changed: boolean };

type Verdict = { allowed: true } | { allowed: false; reason: OrderEditRefusal };

/**
 * What may be edited on an order right now. ONE function answers it for both
 * the service (which enforces it) and the screens (which explain it up front),
 * so the form can never offer something the save will refuse.
 */
export type OrderEditability = {
  /** Priced content: items, fulfilment type, delivery area. */
  content: Verdict;
  /** Items specifically — a prescription order freezes its basket but not its delivery. */
  items: Verdict;
  /** Delivery address text and the customer's note. */
  details: Verdict;
  /** Payment is confirmed: priced content may change only if the total comes out equal. */
  totalLocked: boolean;
};

const DETAILS_EDITABLE: ReadonlySet<Order["status"]> = new Set(["pending", "confirmed", "preparing", "ready"]);
const PAYMENT_NOT_CONFIRMED: ReadonlySet<Order["paymentStatus"]> = new Set(["unpaid", "pending_verification"]);

export function orderEditability(
  order: Pick<Order, "status" | "channel" | "paymentStatus" | "rxReviewStatus">,
  facts: { hasLiveFiscalDocument: boolean },
): OrderEditability {
  const no = (reason: OrderEditRefusal): Verdict => ({ allowed: false, reason });
  const yes: Verdict = { allowed: true };

  // A POS sale is never edited here, not even its note: it sits in `pending`
  // forever (its status column is the fulfilment axis and a till sale has no
  // fulfilment), so no status rule below would ever close it. A till sale is
  // corrected only through the POS refund and void flows (spec §8, out of scope).
  if (order.channel === "pos") {
    const pos = no("pos_sale");
    return { content: pos, items: pos, details: pos, totalLocked: !PAYMENT_NOT_CONFIRMED.has(order.paymentStatus) };
  }
  // `pending` is the only state in which the merchant has not yet accepted the order.
  const content: Verdict =
    order.status !== "pending" ? no("status_content")
    : facts.hasLiveFiscalDocument ? no("fiscal_issued")
    : yes;
  const items: Verdict = !content.allowed ? content : order.rxReviewStatus !== "not_required" ? no("prescription") : yes;
  const details: Verdict = DETAILS_EDITABLE.has(order.status) ? yes : no("status_details");
  return { content, items, details, totalLocked: !PAYMENT_NOT_CONFIRMED.has(order.paymentStatus) };
}

/** Whether the screens offer an edit at all (the "Edit order" link). */
export function isAnythingEditable(can: OrderEditability): boolean {
  return can.content.allowed || can.details.allowed;
}

/** A fiscal document for this order that ETA has not rejected — it lists the order's lines. */
async function hasLiveFiscalDocument(tx: Tx, orderId: string): Promise<boolean> {
  const [row] = await tx.select({ id: etaSubmissions.id }).from(etaSubmissions)
    .where(and(eq(etaSubmissions.orderId, orderId), ne(etaSubmissions.status, "rejected"))).limit(1);
  return Boolean(row);
}

/** The editability of one order, for the screens. */
export async function getOrderEditability(tenantId: string, orderId: string): Promise<OrderEditability> {
  return withTenant(tenantId, async (tx) => {
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1);
    if (!order) throw new OrderNotFoundError();
    return orderEditability(order, { hasLiveFiscalDocument: await hasLiveFiscalDocument(tx, orderId) });
  });
}

/** A sanity bound, not a business rule: `quantity` is a 32-bit integer column
 *  and a mistyped 100000 should be a clear refusal, not a six-figure order. */
const MAX_LINE_QUANTITY = 9999;
const round2 = (n: number) => Math.round(n * 100) / 100;

function assertQuantity(q: unknown, min: 0 | 1): asserts q is number {
  if (typeof q !== "number" || !Number.isInteger(q) || q < min || q > MAX_LINE_QUANTITY) {
    throw new OrderValidationError("bad quantity");
  }
}

/**
 * The per-unit price a KEPT line was sold at — the price the customer was
 * quoted, which a quantity change must keep.
 *
 * Read from the line's own snapshot (`unitBasePrice` + modifier deltas) when
 * that reproduces the stored line total; otherwise derived from the stored
 * money itself. The fallback exists because the two representations differ by
 * row: a variant, dimensional or till-replayed line already stores the full
 * unit price in `unitBasePrice`, and a replayed line can ALSO carry modifier
 * deltas — adding them again would double-charge.
 */
function quotedUnitPrice(item: OrderItem): number {
  const discount = Number(item.discountAmount);
  const stored = Number(item.lineTotal);
  const fromSnapshot = Number(item.unitBasePrice) + item.selectedModifiers.reduce((s, m) => s + Number(m.priceDelta), 0);
  if (Math.abs(computeLineTotal({ unitPrice: fromSnapshot, quantity: item.quantity, discountAmount: discount }) - stored) < 0.005) {
    return fromSnapshot;
  }
  return (stored + discount) / item.quantity;
}

function snapshot(order: Order, items: OrderItem[]): OrderEditSnapshot {
  return {
    fulfillmentType: order.fulfillmentType,
    deliveryAreaId: order.deliveryAreaId,
    deliveryAreaName: order.deliveryAreaNameSnapshot,
    deliveryAddressText: order.deliveryAddressText,
    notes: order.notes,
    items: [...items]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((i) => ({
        id: i.id, productId: i.productId, variantId: i.variantId, nameEn: i.nameEn, nameAr: i.nameAr,
        quantity: i.quantity, lineTotal: i.lineTotal,
      })),
    subtotal: order.subtotal,
    discountAmount: order.discountAmount,
    serviceChargeAmount: order.serviceChargeAmount,
    vatAmount: order.vatAmount,
    deliveryFee: order.deliveryFee,
    total: order.total,
  };
}

async function loadDetail(tx: Tx, order: Order): Promise<OrderDetail> {
  const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, order.id));
  const events = await tx.select().from(orderStatusEvents)
    .where(eq(orderStatusEvents.orderId, order.id)).orderBy(orderStatusEvents.createdAt);
  return { ...order, items, events };
}

export async function editOrder(
  tenantId: string, orderId: string, patch: OrderEditPatch, actor: OrderActor,
): Promise<OrderEditResult> {
  // Everything that reads through the global `db` happens HERE, before the
  // tenant transaction opens: tenant, pricing settings, stock policy and the
  // editor's name are each a second pool connection, and taking one while
  // `withTenant` holds its own is the one-request-two-connections deadlock.
  const tenant = await getTenantById(tenantId);
  if (!tenant) throw new OrderNotFoundError();
  const caps = getCapabilities(tenant.vertical as VerticalId);
  const pricing = await getCheckoutPricing(tenantId);
  const allowNegative = caps.inventory && await getAllowNegativeStock(tenantId);
  const [editor] = await db.select({ id: users.id, name: users.name }).from(users)
    .where(and(eq(users.id, actor.actorUserId), eq(users.tenantId, tenantId))).limit(1);
  if (!editor) throw new OrderNotFoundError();

  const result = await withTenant(tenantId, async (tx) => {
    // Row lock: the status and money read below must still be true when the
    // write lands. Without it a confirm (or a payment) could commit between
    // this read and the UPDATE and the edit would rewrite a confirmed order.
    const [order] = await tx.select().from(orders).where(eq(orders.id, orderId)).limit(1).for("update");
    if (!order) throw new OrderNotFoundError();
    // Checked against the LOCKED row, so a change that commits after this
    // point waits for the edit and then sees its new updatedAt in turn.
    if (patch.expectedUpdatedAt !== undefined && order.updatedAt.toISOString() !== patch.expectedUpdatedAt) {
      throw new OrderEditConflictError(await loadDetail(tx, order));
    }
    const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, orderId));
    const before = snapshot(order, items);

    // ---- 1. What the items become -------------------------------------
    const byId = new Map(items.map((i) => [i.id, i]));
    const requested = new Map<string, number>();
    for (const l of patch.lines ?? []) {
      if (!byId.has(l.orderItemId)) throw new OrderValidationError("unknown order line");
      assertQuantity(l.quantity, 0);
      requested.set(l.orderItemId, l.quantity);
    }
    // The early out-of-stock rule of the order's OWN channel — the one its
    // checkout applied (#227 review). Never the till's: a POS sale is not
    // edited here at all, and allowNegativeStock is a till policy.
    const refuseOutOfStock = refusesOutOfStock(order.channel, { allowNegative });
    const removed: OrderItem[] = [];
    const requantified: { item: OrderItem; quantity: number; lineTotal: number; discount: number }[] = [];
    let itemsGross = 0;
    for (const item of items) {
      const quantity = requested.get(item.id) ?? item.quantity;
      if (quantity === 0) { removed.push(item); continue; }
      if (quantity === item.quantity) { itemsGross += Number(item.lineTotal); continue; }
      if (quantity > item.quantity && refuseOutOfStock) await assertLineInStock(tx, item);
      const unit = quotedUnitPrice(item);
      // A line discount is kept, capped at what the smaller line is worth.
      const discount = Math.min(Number(item.discountAmount), round2(unit * quantity));
      const lineTotal = computeLineTotal({ unitPrice: unit, quantity, discountAmount: discount });
      requantified.push({ item, quantity, lineTotal, discount });
      itemsGross += lineTotal;
    }
    const added = [];
    for (const line of patch.addLines ?? []) {
      assertQuantity(line.quantity, 1);
      // Same resolver, same rules as checkout on this order's channel: staff
      // cannot add to a web or WhatsApp order what the storefront itself shows
      // as sold out — whatever the tenant's till policy on negative stock.
      const resolved = await resolveCatalogLine(
        tx, { branchId: order.branchId, refuseOutOfStock, pharmacistReview: caps.pharmacistReview }, line,
      );
      // A prescription-only product needs a script and a pharmacist's review,
      // neither of which an edit can supply.
      if (resolved.requiresRxReview) throw new OrderNotEditableError("prescription");
      added.push(resolved);
      itemsGross += resolved.lineTotal;
    }
    itemsGross = round2(itemsGross);
    const itemsChanged = removed.length > 0 || requantified.length > 0 || added.length > 0;
    if (items.length - removed.length + added.length === 0) throw new OrderNotEditableError("empty");

    // ---- 2. Fulfilment, area, address, the customer's note --------------
    const fulfillmentType = patch.fulfillmentType ?? order.fulfillmentType;
    if (fulfillmentType !== "pickup" && fulfillmentType !== "delivery") throw new OrderValidationError("bad fulfilment type");
    let deliveryAreaId: string | null = null;
    let deliveryAreaName: string | null = null;
    let deliveryAddressText: string | null = null;
    let deliveryFee = 0;
    if (fulfillmentType === "delivery") {
      deliveryAreaId = patch.areaId !== undefined ? patch.areaId : order.deliveryAreaId;
      if (!deliveryAreaId) throw new AreaNotDeliverableError();
      const address = (patch.addressText !== undefined ? patch.addressText : order.deliveryAddressText)?.trim() ?? "";
      if (!address) throw new OrderValidationError("missing delivery address");
      if (address.length > MAX_TEXT_LENGTH) throw new OrderValidationError("delivery address too long");
      deliveryAddressText = address;

      const sameArea = order.fulfillmentType === "delivery" && deliveryAreaId === order.deliveryAreaId;
      if (sameArea) {
        // Unchanged area: the fee and name the customer was quoted at
        // placement, whatever the area costs (or is called) today.
        deliveryAreaName = order.deliveryAreaNameSnapshot;
        deliveryFee = Number(order.deliveryFee);
      } else {
        // A new area is quoted live, and must be one this branch delivers to.
        // The area's MINIMUM ORDER is deliberately not enforced here — it
        // guards placement, not a merchant's own correction (spec §8).
        const [area] = UUID.test(deliveryAreaId)
          ? await tx.select().from(deliveryAreas).where(and(
              eq(deliveryAreas.id, deliveryAreaId), eq(deliveryAreas.branchId, order.branchId), eq(deliveryAreas.isActive, true),
            )).limit(1)
          : [];
        if (!area) throw new AreaNotDeliverableError();
        deliveryAreaName = area.nameEn;
        deliveryFee = Number(area.deliveryFee);
      }
    }
    const fulfilmentChanged = fulfillmentType !== order.fulfillmentType || deliveryAreaId !== order.deliveryAreaId;

    const notes = patch.notes !== undefined ? (patch.notes?.trim() || null) : order.notes;
    if (notes && notes.length > MAX_TEXT_LENGTH) throw new OrderValidationError("note too long");
    const detailsChanged = deliveryAddressText !== order.deliveryAddressText || notes !== order.notes;

    // "Priced content": anything that can move the total, the stock or what a
    // tax document would list. Address text and the note are not.
    const contentChanged = itemsChanged || fulfilmentChanged;
    if (!contentChanged && !detailsChanged) return { order: await loadDetail(tx, order), changed: false, publish: false };

    // ---- The rules (spec §8). Checked against the row locked above, and only
    // for what this edit actually changes: a request that re-sends the current
    // fulfilment type next to a new note is a note edit.
    const can = orderEditability(order, {
      hasLiveFiscalDocument: contentChanged ? await hasLiveFiscalDocument(tx, orderId) : false,
    });
    if (contentChanged && !can.content.allowed) throw new OrderNotEditableError(can.content.reason);
    if (itemsChanged && !can.items.allowed) throw new OrderNotEditableError(can.items.reason);
    if (detailsChanged && !can.details.allowed) throw new OrderNotEditableError(can.details.reason);

    // ---- 3. Money — recomputed ONLY when priced content changed ----------
    // Correcting a flat number must never move money, even if the tenant's
    // VAT settings changed since the order was placed.
    let moneyColumns: Partial<typeof orders.$inferInsert> = {};
    if (contentChanged) {
      // The order-level discount is recomputed from its RULE, through the same
      // code placeOrder uses — never by rescaling the stored, already-rounded
      // amount, which drifted from checkout and compounded on every edit
      // (#227 review). The trade-account percentage is the only order-level
      // discount a web or WhatsApp order carries; a manual one exists only on
      // a POS sale, which is never edited here (spec §8).
      const discount = orderLevelDiscount(itemsGross, 0, await tradeDiscountFor(tx, order.customerId, caps, itemsGross));
      // The single source of order money math — never recomputed by hand here.
      const totals = computeOrderTotals(pricing, itemsGross - discount, deliveryFee);
      // Payment already taken: the customer paid THIS total. A swap that lands
      // on the same figure is fine; anything else is a refund or a new order.
      if (can.totalLocked && Math.abs(totals.total - Number(order.total)) > 0.001) {
        throw new OrderNotEditableError("payment_confirmed");
      }
      moneyColumns = {
        subtotal: money(totals.subtotal),
        vatRateSnapshot: money(totals.vatRate),
        vatAmount: money(totals.vatAmount),
        serviceChargeAmount: totals.serviceChargeAmount > 0 ? money(totals.serviceChargeAmount) : null,
        deliveryFee: money(totals.deliveryFee),
        discountAmount: money(discount),
        total: money(totals.total),
      };
      // An offline transfer proof still awaiting verification was made for
      // the total at the time it was sent. Remember THAT amount while the total
      // differs from it, so the payments queue cannot verify the proof against
      // a total it does not match (#227 review). Kept across edits: the proof
      // is for the first amount, not for whatever the previous edit left.
      if (order.paymentStatus === "pending_verification") {
        const proofFor = Number(order.paymentProofTotal ?? order.total);
        moneyColumns.paymentProofTotal = Math.abs(proofFor - totals.total) < 0.001 ? null : money(proofFor);
      }
    }
    const totalChanged = moneyColumns.total !== undefined && moneyColumns.total !== order.total;

    // ---- 4. Stock, through the inventory module ------------------------
    const byUserId = editor.id;
    for (const item of removed) {
      if (caps.inventory) await reverseOrderDeductions(tx, { tenantId, orderId, orderItemIds: [item.id], byUserId });
      await tx.delete(orderItems).where(eq(orderItems.id, item.id));
    }
    for (const { item, quantity, lineTotal, discount: lineDiscount } of requantified) {
      // Reverse this line's deductions in full, then deduct the new quantity
      // against the SAME order item. Reversal is idempotent per ledger row, so
      // a later cancel reverses only the second, live set of deductions.
      if (caps.inventory) await reverseOrderDeductions(tx, { tenantId, orderId, orderItemIds: [item.id], byUserId });
      await tx.update(orderItems)
        .set({ quantity, lineTotal: money(lineTotal), discountAmount: money(lineDiscount) })
        .where(eq(orderItems.id, item.id));
      if (caps.inventory) {
        await deductForOrderLine(tx, {
          tenantId, branchId: order.branchId, productId: item.productId, variantId: item.variantId,
          quantity, orderItemId: item.id, allowNegative, byUserId,
          productNameEn: item.nameEn, productNameAr: item.nameAr,
          cutLengthMm: item.dimensions?.lengthMm ?? null,
        });
      }
    }
    for (const { row } of added) {
      const [inserted] = await tx.insert(orderItems).values({ ...row, tenantId, orderId }).returning({ id: orderItems.id });
      if (caps.inventory) {
        await deductForOrderLine(tx, {
          tenantId, branchId: order.branchId, productId: row.productId, variantId: row.variantId,
          quantity: row.quantity, orderItemId: inserted.id, allowNegative, byUserId,
          productNameEn: row.nameEn, productNameAr: row.nameAr,
          cutLengthMm: row.dimensions?.lengthMm ?? null,
        });
      }
    }

    // ---- 5. The order row ----------------------------------------------
    const [updated] = await tx.update(orders).set({
      ...moneyColumns,
      fulfillmentType, deliveryAreaId, deliveryAreaNameSnapshot: deliveryAreaName, deliveryAddressText, notes,
      updatedAt: new Date(),
    }).where(eq(orders.id, orderId)).returning();

    // ---- 6. The customer ------------------------------------------------
    // What they ordered or what they pay changed: a WhatsApp customer is told
    // in the chat, on this transaction. A web customer's tracking page
    // refetches on the realtime event published after commit.
    if (itemsChanged || totalChanged) await enqueueOrderEditedUpdate(tx, updated);

    // ---- 7. The record --------------------------------------------------
    const detail = await loadDetail(tx, updated);
    const after = snapshot(updated, detail.items);
    await tx.insert(orderEditEvents).values({
      tenantId, orderId, editedByUserId: editor.id, editorName: editor.name, changes: { before, after },
    });
    await recordAuditEvent(
      { tenantId, branchId: order.branchId, actorUserId: editor.id, fingerprint: actor.fingerprint ?? emptyFingerprint() },
      {
        action: "order.edited", entityType: "order", entityId: orderId,
        summary: `Order #${order.orderNumber} edited (${before.total} → ${after.total})`,
        // Field NAMES, ids, quantities and money — never the address or the
        // note. The full before/after, which may hold both, is the tenant-
        // scoped `order_edit_events` row written just above.
        metadata: {
          changed: [
            ...(itemsChanged ? ["items"] : []),
            ...(fulfillmentType !== order.fulfillmentType ? ["fulfillmentType"] : []),
            ...(deliveryAreaId !== order.deliveryAreaId ? ["deliveryArea"] : []),
            ...(deliveryAddressText !== order.deliveryAddressText ? ["deliveryAddressText"] : []),
            ...(notes !== order.notes ? ["notes"] : []),
          ],
          before: { total: before.total, fulfillmentType: before.fulfillmentType, deliveryAreaId: before.deliveryAreaId },
          after: { total: after.total, fulfillmentType: after.fulfillmentType, deliveryAreaId: after.deliveryAreaId },
          items: itemDiff(before, after),
          roleKey: actor.roleKey ?? null,
        },
        actorType: "user",
      },
      tx,
    );
    return { order: detail, changed: true, publish: true };
  });

  // Post-commit, like every other order write (see placeOrder): the customer's
  // status page and the other dashboards refetch on this.
  if (result.publish) await publishTenantEvent(tenantId, { type: "orders.changed", entityIds: [orderId] });
  return { order: result.order, changed: result.changed };
}

/** Lines whose quantity differs between two snapshots; `null` = not on the order. */
function itemDiff(before: OrderEditSnapshot, after: OrderEditSnapshot) {
  const was = new Map(before.items.map((i) => [i.id, i]));
  const is = new Map(after.items.map((i) => [i.id, i]));
  const out: { orderItemId: string; productId: string; before: number | null; after: number | null }[] = [];
  for (const id of new Set([...was.keys(), ...is.keys()])) {
    const b = was.get(id), a = is.get(id);
    if (b?.quantity === a?.quantity) continue;
    out.push({ orderItemId: id, productId: (b ?? a)!.productId, before: b?.quantity ?? null, after: a?.quantity ?? null });
  }
  return out;
}

/** An order's edits, oldest first, each with its full before and after. */
export async function listOrderEdits(tenantId: string, orderId: string): Promise<OrderEditEvent[]> {
  return withTenant(tenantId, (tx) =>
    tx.select().from(orderEditEvents).where(eq(orderEditEvents.orderId, orderId))
      .orderBy(asc(orderEditEvents.createdAt), asc(orderEditEvents.id)));
}
