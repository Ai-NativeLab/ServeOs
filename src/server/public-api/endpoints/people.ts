import { and, eq, getTableColumns, gte, lt, asc } from "drizzle-orm";
import { z } from "zod";
import { recordAuditEvent } from "@/server/audit/service";
import { orders, orderItems, orderStatusEvents, orderStatusEnum, orderChannelEnum, paymentStatusEnum, type OrderStatus } from "@/server/ordering/schema";
import { transitionStatus } from "@/server/ordering/service";
import { customers } from "@/server/customers/schema";
import { deliveryAreas } from "@/server/branches/schema";
import type { PublicApiContext, PublicApiHandler } from "../handler";
import { notFound } from "../errors";
import { serializeCustomer, serializeDeliveryArea, serializeOrder } from "../serializers";
import { allOf, dateParam, decodeCursor, enumParam, keyset, page, parseLimit, pathId, tsText, uuidParam } from "../params";

const ORDER_PII_FIELDS = ["customerName", "customerPhone", "customerEmail", "deliveryAddressText"];
const CUSTOMER_PII_FIELDS = ["name", "email", "phone", "defaultAddressText"];

/**
 * A key read personal data: record THAT it happened (entity ids, field names),
 * never the values — the rule `recordCustomerPiiView` follows for staff. One
 * event per request; an empty page records nothing.
 */
async function recordApiPiiRead(ctx: PublicApiContext, entityType: "order" | "customer", ids: string[], fields: string[]) {
  if (ids.length === 0) return;
  await ctx.withTenant((tx) => recordAuditEvent(
    { tenantId: ctx.tenantId, actorUserId: null, fingerprint: ctx.audit.fingerprint },
    {
      action: "customer.pii_viewed",
      entityType,
      entityId: ids.length === 1 ? ids[0] : "list",
      summary: `Customer personal data read via API key ${ctx.key.prefix} (${ids.length} ${entityType}${ids.length === 1 ? "" : "s"})`,
      metadata: { apiKeyId: ctx.key.id, via: "public_api", entityIds: ids, fields },
      actorType: "api_key",
    },
    tx,
  ));
}

// ── orders ──────────────────────────────────────────────────────────────────

export const listOrdersHandler: PublicApiHandler<Record<string, string>> = async (ctx, { url }) => {
  const limit = parseLimit(url);
  const status = enumParam(url, "status", orderStatusEnum.enumValues);
  const channel = enumParam(url, "channel", orderChannelEnum.enumValues);
  const paymentStatus = enumParam(url, "payment_status", paymentStatusEnum.enumValues);
  const branchId = uuidParam(url, "branch_id");
  const after = dateParam(url, "placed_after");
  const before = dateParam(url, "placed_before");
  const ks = keyset(orders.placedAt, orders.id, decodeCursor(url));
  const rows = await ctx.withTenant((tx) =>
    tx.select({ ...getTableColumns(orders), _ts: tsText(orders.placedAt) }).from(orders)
      .where(allOf(
        eq(orders.tenantId, ctx.tenantId),
        status ? eq(orders.status, status) : undefined,
        channel ? eq(orders.channel, channel) : undefined,
        paymentStatus ? eq(orders.paymentStatus, paymentStatus) : undefined,
        branchId ? eq(orders.branchId, branchId) : undefined,
        after ? gte(orders.placedAt, after) : undefined,
        before ? lt(orders.placedAt, before) : undefined,
        ks.where,
      ))
      .orderBy(...ks.orderBy)
      .limit(limit + 1),
  );
  const result = page(rows, limit, (r) => serializeOrder(r));
  await recordApiPiiRead(ctx, "order", result.data.map((o) => o.id), ORDER_PII_FIELDS);
  return { body: result };
};

async function loadOrderDetail(ctx: PublicApiContext, id: string) {
  return ctx.withTenant(async (tx) => {
    const [order] = await tx.select().from(orders).where(and(eq(orders.id, id), eq(orders.tenantId, ctx.tenantId))).limit(1);
    if (!order) throw notFound("Order");
    const items = await tx.select().from(orderItems).where(eq(orderItems.orderId, id));
    const events = await tx.select().from(orderStatusEvents).where(eq(orderStatusEvents.orderId, id)).orderBy(asc(orderStatusEvents.createdAt));
    return serializeOrder(order, items, events);
  });
}

export const getOrderHandler: PublicApiHandler<{ id: string }> = async (ctx, { params }) => {
  const data = await loadOrderDetail(ctx, pathId(params.id, "Order"));
  await recordApiPiiRead(ctx, "order", [data.id], ORDER_PII_FIELDS);
  return { body: { data } };
};

const statusChange = z.object({
  status: z.enum(orderStatusEnum.enumValues),
  reason: z.string().trim().min(1).max(500).optional(),
}).strict();

/**
 * `orders:write` is THIS and nothing else: the existing state machine with all
 * its side effects (Rx and payment gates, restock on cancel, WhatsApp status
 * message, realtime publish, audit, webhooks). The key is the actor.
 */
export const changeOrderStatusHandler: PublicApiHandler<{ id: string }> = async (ctx, { params, body }) => {
  const id = pathId(params.id, "Order");
  const input = statusChange.parse(body);
  await transitionStatus(ctx.tenantId, id, input.status as OrderStatus, null, input.reason, {
    fingerprint: ctx.audit.fingerprint, actorType: "api_key", apiKeyId: ctx.key.id,
  });
  // The response carries PII like any order read, and is recorded as one.
  const data = await loadOrderDetail(ctx, id);
  await recordApiPiiRead(ctx, "order", [id], ORDER_PII_FIELDS);
  return { body: { data } };
};

// ── customers ───────────────────────────────────────────────────────────────

export const listCustomersHandler: PublicApiHandler<Record<string, string>> = async (ctx, { url }) => {
  const limit = parseLimit(url);
  const ks = keyset(customers.createdAt, customers.id, decodeCursor(url));
  const rows = await ctx.withTenant((tx) =>
    tx.select({ ...getTableColumns(customers), _ts: tsText(customers.createdAt) }).from(customers)
      .where(allOf(eq(customers.tenantId, ctx.tenantId), ks.where))
      .orderBy(...ks.orderBy)
      .limit(limit + 1),
  );
  const result = page(rows, limit, (r) => serializeCustomer(r));
  await recordApiPiiRead(ctx, "customer", result.data.map((c) => c.id), CUSTOMER_PII_FIELDS);
  return { body: result };
};

export const getCustomerHandler: PublicApiHandler<{ id: string }> = async (ctx, { params }) => {
  const id = pathId(params.id, "Customer");
  const [row] = await ctx.withTenant((tx) =>
    tx.select().from(customers).where(and(eq(customers.id, id), eq(customers.tenantId, ctx.tenantId))).limit(1),
  );
  if (!row) throw notFound("Customer");
  await recordApiPiiRead(ctx, "customer", [row.id], CUSTOMER_PII_FIELDS);
  return { body: { data: serializeCustomer(row) } };
};

// ── delivery areas ──────────────────────────────────────────────────────────

/** Small per tenant (a handful per branch), so one unpaginated list. */
export const listDeliveryAreasHandler: PublicApiHandler<Record<string, string>> = async (ctx, { url }) => {
  const branchId = uuidParam(url, "branch_id");
  const rows = await ctx.withTenant((tx) =>
    tx.select().from(deliveryAreas)
      .where(allOf(eq(deliveryAreas.tenantId, ctx.tenantId), branchId ? eq(deliveryAreas.branchId, branchId) : undefined))
      .orderBy(asc(deliveryAreas.branchId), asc(deliveryAreas.sortOrder), asc(deliveryAreas.id)),
  );
  return { body: { data: rows.map(serializeDeliveryArea), next_cursor: null } };
};

