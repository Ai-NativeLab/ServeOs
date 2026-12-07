/**
 * The post-purchase one-time offer (conversion spec §4). This base has no
 * order-edit rules, so accepting it places a NEW order linked to the first
 * (`order_links`, kind `post_purchase`) — riding the first order's delivery,
 * through `placeOrder` and the promotions engine like any order.
 */
import { and, eq, inArray, or } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { getPublishedMenu } from "@/server/catalog/service";
import { getOrderByToken, placeOrder, scheduleRefusal, type PlaceOrderResult } from "@/server/ordering/service";
import { orders } from "@/server/ordering/schema";
import type { Order } from "@/server/ordering/schema";
import { CouponRejectedError } from "@/server/promotions/errors";
import { getConversionSettings, isOfferCouponLive } from "./settings";
import { conversionEvents, orderLinks } from "./schema";
import { OfferUnavailableError } from "./errors";

/** How long after placing an order the offer is shown. */
export const POST_PURCHASE_WINDOW_MS = 15 * 60_000;

/** What the confirmation page renders. No coupon code (review #237): the
 *  page only says a discount applies; the server applies the code itself. */
export type PostPurchaseOffer = {
  productId: string; nameEn: string; nameAr: string; imageUrl: string | null; unitPrice: number; discounted: boolean;
};

/**
 * The offer for this order, or null: the store has it on, the order is a
 * pending web order placed in the last 15 minutes, it was not itself placed
 * from an offer and has not taken one yet, and the product is on the branch's
 * menu, in stock and needs no choices.
 */
export async function postPurchaseOfferFor(tenantId: string, order: Order, now = new Date()): Promise<PostPurchaseOffer | null> {
  return (await resolveOffer(tenantId, order, now))?.offer ?? null;
}

/** The offer and, server-side only, the coupon code it applies. */
async function resolveOffer(tenantId: string, order: Order, now: Date): Promise<{ offer: PostPurchaseOffer; couponCode: string | null } | null> {
  const settings = (await getConversionSettings(tenantId)).postPurchase;
  if (!settings.enabled || !settings.productId) return null;
  if (order.status !== "pending" || order.channel !== "web") return null;
  if (now.getTime() - order.placedAt.getTime() > POST_PURCHASE_WINDOW_MS) return null;
  const [link] = await withTenant(tenantId, (tx) => tx.select({ id: orderLinks.id }).from(orderLinks)
    .where(or(eq(orderLinks.orderId, order.id), eq(orderLinks.linkedOrderId, order.id))).limit(1));
  if (link) return null;
  // The linked order travels with this one — same time, same fulfilment — so
  // it is not offered when the branch would refuse an order for that time now
  // (a scheduled slot inside the lead time, a closed hour).
  if (await scheduleRefusal(tenantId, order.branchId, order.scheduledFor, now)) return null;
  const menu = await getPublishedMenu(tenantId, order.branchId);
  const p = menu.categories.flatMap((c) => c.products).find((x) => x.id === settings.productId);
  if (!p || !p.inStock || p.variants.length > 0 || p.unitOfMeasure || p.modifierGroups.some((g) => g.required)) return null;
  // The coupon is re-checked on every render: a paused, ended, used-up or
  // unlimited coupon hides the offer rather than promising a discount.
  if (settings.couponCode && !(await isOfferCouponLive(tenantId, settings.couponCode, order.branchId, now))) return null;
  return {
    offer: { productId: p.id, nameEn: p.nameEn, nameAr: p.nameAr, imageUrl: p.imageUrl, unitPrice: p.effectivePrice, discounted: settings.couponCode !== null },
    couponCode: settings.couponCode,
  };
}

/** Accepts the offer for the order behind `token`: places the linked order. */
export async function acceptPostPurchaseOffer(
  tenantId: string, token: string, opts: { fingerprint: AuditFingerprint; now?: Date },
): Promise<PlaceOrderResult> {
  const order = await getOrderByToken(tenantId, token);
  if (!order) throw new OfferUnavailableError("unknown order");
  const resolved = await resolveOffer(tenantId, order, opts.now ?? new Date());
  if (!resolved) throw new OfferUnavailableError("no offer for this order");
  const { offer, couponCode } = resolved;
  try {
    return await placeOrder(tenantId, {
      branchId: order.branchId, fulfillmentType: order.fulfillmentType,
      customerName: order.customerName, customerPhone: order.customerPhone,
      customerId: order.customerId ?? undefined,
      locale: order.locale === "ar" || order.locale === "en" ? order.locale : undefined,
      areaId: order.deliveryAreaId ?? undefined, addressText: order.deliveryAddressText ?? undefined,
      scheduledFor: order.scheduledFor ? order.scheduledFor.toISOString() : undefined,
      lines: [{ productId: offer.productId, quantity: 1, selectedOptionIds: [] }],
      channel: "web",
      couponCode: couponCode ?? undefined,
      linkedTo: { orderId: order.id },
      now: opts.now,
      audit: { fingerprint: opts.fingerprint, actorType: "customer" },
      // Atomic with the new order; the unique (order, kind) index makes a
      // second acceptance — a double tap, a second tab — roll back whole.
      onPlaced: async (tx, placed) => {
        await tx.insert(orderLinks).values({ tenantId, orderId: order.id, linkedOrderId: placed.orderId, kind: "post_purchase" });
        await tx.insert(conversionEvents).values({ tenantId, kind: "post_purchase_accepted", orderId: placed.orderId, productId: offer.productId });
        await recordAuditEvent(
          { tenantId, branchId: order.branchId, actorUserId: null, fingerprint: opts.fingerprint },
          {
            action: "conversion.post_purchase_accepted", entityType: "order", entityId: placed.orderId,
            summary: `Post-purchase offer accepted: order #${placed.orderNumber} linked to #${order.orderNumber}`,
            metadata: { firstOrderId: order.id, productId: offer.productId, couponCode },
            actorType: "customer",
          },
          tx,
        );
      },
    });
  } catch (e) {
    if (e instanceof CouponRejectedError) throw new OfferUnavailableError("the offer's coupon cannot be used any more");
    const err = e as { cause?: { code?: string; constraint?: string }; code?: string; constraint?: string };
    const c = err?.cause ?? err;
    if (c?.code === "23505" && c?.constraint === "order_links_once") throw new OfferUnavailableError("already accepted");
    throw e;
  }
}

/** The order an accepted offer placed from this one, if any (for the page). */
export async function linkedOrderOf(tenantId: string, orderId: string): Promise<string | null> {
  const [row] = await withTenant(tenantId, (tx) => tx.select({ linked: orderLinks.linkedOrderId }).from(orderLinks)
    .where(and(eq(orderLinks.orderId, orderId), eq(orderLinks.kind, "post_purchase"))).limit(1));
  return row?.linked ?? null;
}

export type OrderLinksView = {
  /** The orders this one travels with: the post-purchase orders placed from
   *  it (`post_purchase`), or the first order it was placed from (`first`). */
  travelsWith: { orderId: string; orderNumber: number; role: "first" | "post_purchase" }[];
};

/** For the dashboard order page: which orders travel with this one. */
export async function orderLinksFor(tenantId: string, orderId: string): Promise<OrderLinksView> {
  return withTenant(tenantId, async (tx) => {
    const links = await tx.select().from(orderLinks).where(or(eq(orderLinks.orderId, orderId), eq(orderLinks.linkedOrderId, orderId)));
    if (links.length === 0) return { travelsWith: [] };
    const other = links.map((l) => (l.orderId === orderId
      ? { orderId: l.linkedOrderId, role: "post_purchase" as const }
      : { orderId: l.orderId, role: "first" as const }));
    const numbers = await tx.select({ id: orders.id, orderNumber: orders.orderNumber }).from(orders)
      .where(inArray(orders.id, other.map((o) => o.orderId)));
    return {
      travelsWith: other.flatMap((o) => {
        const n = numbers.find((x) => x.id === o.orderId);
        return n ? [{ orderId: o.orderId, orderNumber: n.orderNumber, role: o.role }] : [];
      }),
    };
  });
}
