import { and, desc, eq, ilike, inArray, isNull, or, sql, type SQL } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { users } from "@/server/auth/schema";
import { branches } from "@/server/branches/schema";
import { normalizePhone, phoneSearchCore } from "@/lib/phone";
import {
  orders, orderStatusEnum, orderChannelEnum, paymentStatusEnum, paymentMethodEnum, fulfillmentTypeEnum,
  type Order, type OrderStatus, type FulfillmentType,
} from "./schema";

/**
 * Server-side order search for the dashboard list and the CSV export (G7).
 * Spec: docs/moai/specs/2026-12-07-order-operations-design.md §4–5.
 *
 * Tenant scoping is RLS (`withTenant`), as everywhere else. No query here
 * names a tenant; the three `orders_tenant_*` indexes lead with `tenant_id`
 * because the policy's predicate is what the planner matches them on.
 */

export type OrderChannel = (typeof orderChannelEnum.enumValues)[number];
export type PaymentStatus = (typeof paymentStatusEnum.enumValues)[number];
export type PaymentMethod = (typeof paymentMethodEnum.enumValues)[number];

export type OrderSearchFilters = {
  /** Free text: customer name, phone, or order number. */
  q?: string;
  statuses?: OrderStatus[];
  /** `YYYY-MM-DD`, a calendar day in the tenant's timezone. Both ends inclusive. */
  dateFrom?: string;
  dateTo?: string;
  channel?: OrderChannel;
  paymentStatus?: PaymentStatus;
  paymentMethod?: PaymentMethod;
  fulfillmentType?: FulfillmentType;
  branchId?: string;
  /** A staff user's id, or `unassigned`. */
  assignee?: string;
};

/** The list's quick tabs, kept from the old client-side queue as named status sets. */
export const ORDER_VIEWS = {
  pending: ["pending"],
  preparing: ["confirmed", "preparing"],
  ready: ["ready", "out_for_delivery"],
} as const satisfies Record<string, readonly OrderStatus[]>;
export type OrderView = keyof typeof ORDER_VIEWS;

/** The compact row the list renders. Carries the phone: the list offers a
 *  WhatsApp link per row, and staff search by it. */
export type OrderListRow = Pick<
  Order,
  "id" | "orderNumber" | "customerName" | "customerPhone" | "fulfillmentType" | "channel" | "total"
  | "status" | "paymentStatus" | "paymentMethod" | "branchId" | "assignedUserId"
> & {
  placedAt: string;
  scheduledFor: string | null;
  assigneeName: string | null;
  /** How many staff notes the order has — the count only, never a body. */
  noteCount: number;
};

export type OrderSearchPage = { rows: OrderListRow[]; nextCursor: string | null };

export const ORDER_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 500;
const MAX_QUERY_LENGTH = 100;

/** `%`, `_` and `\` are LIKE syntax; a customer called "100% Juice" is not a wildcard. */
function escapeLike(term: string): string {
  return term.replace(/[\\%_]/g, (c) => `\\${c}`);
}

/**
 * What a free-text term means. Digits (in any script, with the separators a
 * pasted phone carries, or a leading `#`) are an order number and/or a phone
 * fragment; anything else is part of a customer's name.
 */
function textCondition(raw: string): SQL | undefined {
  const term = raw.trim().slice(0, MAX_QUERY_LENGTH);
  if (!term) return undefined;

  const numeric = term.replace(/^#/, "");
  const digits = normalizePhone(numeric).replace(/^\+/, "");
  const looksNumeric = digits.length > 0 && /^[\d\s+\-().٠-٩۰-۹‎‏‪-‮⁦-⁩]+$/.test(numeric);
  if (looksNumeric) {
    // Matched on the number's core, so `+2010…` finds a stored `010…` and
    // the reverse (see `phoneSearchCore`).
    const byPhone = sql`${orders.customerPhone} LIKE ${`%${phoneSearchCore(normalizePhone(numeric))}%`}`;
    // `#12` can only be an order number. integer is 32-bit: a longer digit
    // string cannot be one, and passing it would be a cast error, not a miss.
    const asNumber = digits.length <= 9 ? Number(digits) : null;
    if (term.startsWith("#")) return asNumber === null ? sql`false` : eq(orders.orderNumber, asNumber);
    return asNumber === null ? byPhone : or(eq(orders.orderNumber, asNumber), byPhone);
  }
  return ilike(orders.customerName, `%${escapeLike(term)}%`);
}

function conditions(filters: OrderSearchFilters, timezone: string): SQL[] {
  const conds: SQL[] = [];
  const text = filters.q ? textCondition(filters.q) : undefined;
  if (text) conds.push(text);
  if (filters.statuses?.length) {
    // `is_open` is what reaches an index — a status condition alone cannot,
    // under RLS (see `orders.isOpen`). Added only when every requested status
    // is an open one, so it narrows the scan without changing the result.
    if (filters.statuses.every((s) => OPEN_STATUSES.has(s))) conds.push(eq(orders.isOpen, true));
    conds.push(inArray(orders.status, filters.statuses));
  }
  // Day bounds are computed by Postgres in the tenant's zone (DST included) and
  // are constants for the scan, so `placed_at` stays an index range.
  if (filters.dateFrom) conds.push(sql`${orders.placedAt} >= (${filters.dateFrom}::date)::timestamp AT TIME ZONE ${timezone}`);
  if (filters.dateTo) conds.push(sql`${orders.placedAt} < ((${filters.dateTo}::date + 1))::timestamp AT TIME ZONE ${timezone}`);
  if (filters.channel) conds.push(eq(orders.channel, filters.channel));
  if (filters.paymentStatus) conds.push(eq(orders.paymentStatus, filters.paymentStatus));
  if (filters.paymentMethod) conds.push(eq(orders.paymentMethod, filters.paymentMethod));
  if (filters.fulfillmentType) conds.push(eq(orders.fulfillmentType, filters.fulfillmentType));
  if (filters.branchId) conds.push(eq(orders.branchId, filters.branchId));
  if (filters.assignee === UNASSIGNED) conds.push(isNull(orders.assignedUserId));
  else if (filters.assignee) conds.push(eq(orders.assignedUserId, filters.assignee));
  return conds;
}

export const UNASSIGNED = "unassigned";

/** The statuses for which `orders.is_open` is true (trigger `orders_set_is_open`, schema.ts). */
const OPEN_STATUSES: ReadonlySet<OrderStatus> = new Set(["pending", "confirmed", "preparing", "ready", "out_for_delivery"]);

/**
 * The cursor is the last row's `(placed_at, id)`. The timestamp travels as the
 * database's own microsecond text, never through a JS `Date`: a Date truncates
 * to milliseconds, and a truncated keyset bound re-reads or skips every row
 * sharing that millisecond.
 */
function encodeCursor(placedAtMicros: string, id: string): string {
  return Buffer.from(`${placedAtMicros}|${id}`, "utf8").toString("base64url");
}

const CURSOR_TS = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}\.\d{6}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function decodeCursor(cursor: string): { ts: string; id: string } | null {
  try {
    const [ts, id] = Buffer.from(cursor, "base64url").toString("utf8").split("|");
    return ts && id && CURSOR_TS.test(ts) && UUID.test(id) ? { ts, id } : null;
  } catch {
    return null;
  }
}

export type OrderSearchOptions = {
  cursor?: string;
  limit?: number;
  /** The tenant's IANA timezone — calendar-day filters are days there. */
  timezone: string;
};

/** A full order row plus what the list and the export both need beside it. */
export type OrderRecord = {
  order: Order;
  assigneeName: string | null;
  branchName: string | null;
  noteCount: number;
  /** `YYYY-MM-DD HH:MM` in the tenant's timezone. */
  placedAtLocal: string;
};

/**
 * One keyset page of full order rows. The list (`searchOrders`) and the CSV
 * export both read through this, so "the filtered list" and "the export of the
 * filtered list" cannot disagree about which orders match.
 */
export async function searchOrderRecords(
  tenantId: string, filters: OrderSearchFilters, opts: OrderSearchOptions,
): Promise<{ records: OrderRecord[]; nextCursor: string | null }> {
  const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? ORDER_PAGE_SIZE)), MAX_PAGE_SIZE);
  const conds = conditions(filters, opts.timezone);
  // A cursor that does not decode is ignored (first page), not an error: it is
  // a query-string value, and a mangled link should still show orders.
  const cursor = opts.cursor ? decodeCursor(opts.cursor) : null;
  if (cursor) {
    conds.push(sql`(${orders.placedAt}, ${orders.id}) < (${cursor.ts}::timestamp AT TIME ZONE 'UTC', ${cursor.id}::uuid)`);
  }

  const rows = await withTenant(tenantId, (tx) =>
    tx.select({
      order: orders,
      placedAtMicros: sql<string>`to_char(${orders.placedAt} AT TIME ZONE 'UTC', 'YYYY-MM-DD HH24:MI:SS.US')`,
      placedAtLocal: sql<string>`to_char(${orders.placedAt} AT TIME ZONE ${opts.timezone}, 'YYYY-MM-DD HH24:MI')`,
      assigneeName: users.name,
      branchName: branches.name,
      // Correlated count on `order_notes_order`; evaluated for the page's rows only.
      noteCount: sql<number>`(SELECT COUNT(*) FROM order_notes n WHERE n.order_id = ${orders.id})`.mapWith(Number),
    })
      .from(orders)
      .leftJoin(users, eq(users.id, orders.assignedUserId))
      .leftJoin(branches, eq(branches.id, orders.branchId))
      .where(conds.length > 0 ? and(...conds) : undefined)
      .orderBy(desc(orders.placedAt), desc(orders.id))
      // One extra row answers "is there an older page?" without a COUNT.
      .limit(limit + 1),
  );

  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    records: page.map(({ placedAtMicros: _micros, ...r }) => r),
    nextCursor: rows.length > limit && last ? encodeCursor(last.placedAtMicros, last.order.id) : null,
  };
}

export async function searchOrders(
  tenantId: string, filters: OrderSearchFilters, opts: OrderSearchOptions,
): Promise<OrderSearchPage> {
  const { records, nextCursor } = await searchOrderRecords(tenantId, filters, opts);
  return {
    rows: records.map(({ order: o, assigneeName, noteCount }) => ({
      id: o.id, orderNumber: o.orderNumber, customerName: o.customerName, customerPhone: o.customerPhone,
      fulfillmentType: o.fulfillmentType, channel: o.channel, total: o.total, status: o.status,
      paymentStatus: o.paymentStatus, paymentMethod: o.paymentMethod, branchId: o.branchId,
      assignedUserId: o.assignedUserId,
      placedAt: o.placedAt.toISOString(),
      scheduledFor: o.scheduledFor ? o.scheduledFor.toISOString() : null,
      assigneeName, noteCount,
    })),
    nextCursor,
  };
}

/**
 * Whether MORE THAN `max` orders match — answered by counting at most
 * `max + 1` rows, never the whole match set. The export uses it to know,
 * before the first byte is sent, whether it is about to hit its row cap.
 */
export async function matchesMoreThan(
  tenantId: string, filters: OrderSearchFilters, opts: { timezone: string; max: number },
): Promise<boolean> {
  const conds = conditions(filters, opts.timezone);
  const rows = await withTenant(tenantId, (tx) =>
    tx.select({ id: orders.id }).from(orders)
      .where(conds.length > 0 ? and(...conds) : undefined)
      .limit(opts.max + 1));
  return rows.length > opts.max;
}

type RawParams = Record<string, string | string[] | undefined>;

/** Query string → filters. Unknown or malformed values are dropped, never passed on. */
export function parseOrderSearchParams(sp: RawParams): OrderSearchFilters {
  const first = (k: string): string | undefined => {
    const v = sp[k];
    const s = Array.isArray(v) ? v[0] : v;
    return s?.trim() ? s.trim() : undefined;
  };
  const all = (k: string): string[] => {
    const v = sp[k];
    return (Array.isArray(v) ? v : v ? [v] : []).map((s) => s.trim()).filter(Boolean);
  };
  const oneOf = <T extends string>(k: string, allowed: readonly T[]): T | undefined => {
    const v = first(k);
    return v && (allowed as readonly string[]).includes(v) ? (v as T) : undefined;
  };

  const filters: OrderSearchFilters = {};
  const q = first("q");
  if (q) filters.q = q.slice(0, MAX_QUERY_LENGTH);

  // Explicit statuses win over a quick view; a view is only a named status set.
  const statuses = [...new Set(all("status"))]
    .filter((s): s is OrderStatus => (orderStatusEnum.enumValues as readonly string[]).includes(s));
  const view = first("view");
  if (statuses.length > 0) filters.statuses = statuses;
  else if (view && view in ORDER_VIEWS) filters.statuses = [...ORDER_VIEWS[view as OrderView]];

  const from = first("from");
  if (from && isCalendarDay(from)) filters.dateFrom = from;
  const to = first("to");
  if (to && isCalendarDay(to)) filters.dateTo = to;

  const channel = oneOf("channel", orderChannelEnum.enumValues);
  if (channel) filters.channel = channel;
  const paymentStatus = oneOf("payment", paymentStatusEnum.enumValues);
  if (paymentStatus) filters.paymentStatus = paymentStatus;
  const paymentMethod = oneOf("method", paymentMethodEnum.enumValues);
  if (paymentMethod) filters.paymentMethod = paymentMethod;
  const fulfillmentType = oneOf("type", fulfillmentTypeEnum.enumValues);
  if (fulfillmentType) filters.fulfillmentType = fulfillmentType;

  const branch = first("branch");
  if (branch && UUID.test(branch)) filters.branchId = branch;
  const assignee = first("assignee");
  if (assignee && (assignee === UNASSIGNED || UUID.test(assignee))) filters.assignee = assignee;
  return filters;
}

/** A real calendar day, not just the shape of one: `2026-13-45` would be a cast error in SQL. */
function isCalendarDay(value: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
}

/**
 * Filters → query string, the inverse of `parseOrderSearchParams`. The list's
 * pagination links, quick tabs and the export button all carry the current
 * filters this way, so a filtered list is one shareable URL.
 */
export function orderSearchQueryString(filters: OrderSearchFilters, extra: Record<string, string | undefined> = {}): string {
  const p = new URLSearchParams();
  if (filters.q) p.set("q", filters.q);
  for (const s of filters.statuses ?? []) p.append("status", s);
  if (filters.dateFrom) p.set("from", filters.dateFrom);
  if (filters.dateTo) p.set("to", filters.dateTo);
  if (filters.channel) p.set("channel", filters.channel);
  if (filters.paymentStatus) p.set("payment", filters.paymentStatus);
  if (filters.paymentMethod) p.set("method", filters.paymentMethod);
  if (filters.fulfillmentType) p.set("type", filters.fulfillmentType);
  if (filters.branchId) p.set("branch", filters.branchId);
  if (filters.assignee) p.set("assignee", filters.assignee);
  for (const [k, v] of Object.entries(extra)) if (v) p.set(k, v);
  return p.toString();
}
