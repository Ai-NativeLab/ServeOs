import { sql, type SQL } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import type { MarketingChannel } from "./schema";

/**
 * Campaign audiences (#229), computed per tenant and ONLY from customers who
 * gave marketing consent on the campaign's channel — never from the order
 * table alone. Orders are matched to a consent by the phone recorded on it
 * (the order's normalised `customer_phone`); cancelled and rejected orders
 * never count as buying anything.
 */
export type Segment =
  | { kind: "all" }
  | { kind: "repeat" }
  | { kind: "lapsed"; days: number }
  | { kind: "product"; productId: string }
  | { kind: "category"; categoryId: string };

export type SegmentRecipient = { consentId: string; address: string; phone: string };

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Validates untrusted input (a form, a stored campaign) into a Segment. */
export function parseSegment(raw: unknown): Segment {
  const r = (raw ?? {}) as Record<string, unknown>;
  switch (r.kind) {
    case "all": return { kind: "all" };
    case "repeat": return { kind: "repeat" };
    case "lapsed": {
      const days = Number(r.days);
      if (!Number.isInteger(days) || days < 1 || days > 3650) throw new RangeError("lapsed days must be 1-3650");
      return { kind: "lapsed", days };
    }
    case "product":
      if (typeof r.productId !== "string" || !UUID.test(r.productId)) throw new RangeError("productId must be a uuid");
      return { kind: "product", productId: r.productId };
    case "category":
      if (typeof r.categoryId !== "string" || !UUID.test(r.categoryId)) throw new RangeError("categoryId must be a uuid");
      return { kind: "category", categoryId: r.categoryId };
    default:
      throw new RangeError("unknown segment");
  }
}

export function describeSegment(s: Segment): string {
  switch (s.kind) {
    case "all": return "All opted-in customers";
    case "repeat": return "Repeat buyers (2+ completed orders)";
    case "lapsed": return `Lapsed buyers (no order in ${s.days} days)`;
    case "product": return "Buyers of a product";
    case "category": return "Buyers of a category";
  }
}

const LIVE = sql`o.status NOT IN ('cancelled', 'rejected')`;

function segmentFilter(s: Segment, now: Date): SQL {
  const mine = sql`o.tenant_id = c.tenant_id AND o.customer_phone = c.phone`;
  switch (s.kind) {
    case "all":
      return sql`TRUE`;
    case "repeat":
      return sql`(SELECT COUNT(*) FROM orders o WHERE ${mine} AND o.status = 'completed') >= 2`;
    case "lapsed": {
      const since = new Date(now.getTime() - s.days * 86_400_000);
      return sql`EXISTS (SELECT 1 FROM orders o WHERE ${mine} AND ${LIVE})
        AND NOT EXISTS (SELECT 1 FROM orders o WHERE ${mine} AND ${LIVE} AND o.placed_at >= ${since.toISOString()}::timestamptz)`;
    }
    case "product":
      return sql`EXISTS (SELECT 1 FROM orders o JOIN order_items i ON i.order_id = o.id
        WHERE ${mine} AND ${LIVE} AND i.product_id = ${s.productId}::uuid)`;
    case "category":
      return sql`EXISTS (SELECT 1 FROM orders o JOIN order_items i ON i.order_id = o.id JOIN products p ON p.id = i.product_id
        WHERE ${mine} AND ${LIVE} AND p.category_id = ${s.categoryId}::uuid)`;
  }
}

/** Granted consent on `channel`, and — for WhatsApp — no STOP on record. */
function consentFilter(tenantId: string, channel: MarketingChannel): SQL {
  return sql`c.tenant_id = ${tenantId} AND c.channel = ${channel} AND c.status = 'granted'
    AND (c.channel <> 'whatsapp' OR NOT EXISTS (
      SELECT 1 FROM whatsapp_opt_outs x WHERE x.tenant_id = c.tenant_id AND x.wa_id = c.address))`;
}

export async function resolveSegment(
  tenantId: string, channel: MarketingChannel, segment: Segment, now = new Date(),
): Promise<SegmentRecipient[]> {
  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<SegmentRecipient>(sql`
      SELECT c.id AS "consentId", c.address, c.phone FROM marketing_consents c
      WHERE ${consentFilter(tenantId, channel)} AND ${segmentFilter(segment, now)}
      ORDER BY c.granted_at, c.id
    `);
    return rows;
  });
}

export async function countSegment(tenantId: string, channel: MarketingChannel, segment: Segment, now = new Date()): Promise<number> {
  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ n: number }>(sql`
      SELECT COUNT(*)::int AS n FROM marketing_consents c
      WHERE ${consentFilter(tenantId, channel)} AND ${segmentFilter(segment, now)}
    `);
    return Number(rows[0]?.n ?? 0);
  });
}
