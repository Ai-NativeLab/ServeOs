import { sql } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { getCampaign } from "./campaigns";

/**
 * What a campaign did (#229), all read from records rather than estimated:
 *
 *   recipients  — rows queued when it started;
 *   sent        — accepted by the provider;
 *   delivered   — email: Resend's `delivered` event; WhatsApp: Meta's
 *                 `delivered` or `read` status callback. Only where the
 *                 provider reports it, so it can trail `sent`;
 *   failed      — gave up after retries, plus email bounces and WhatsApp
 *                 `failed` callbacks (which include users who stopped
 *                 marketing in WhatsApp itself, Meta error 131050);
 *   skipped     — never sent, by recorded reason;
 *   optedOutAfter — consent withdrawn, or WhatsApp STOP, after their message;
 *   orders      — orders by recipients (matched by phone) placed within 7 days
 *                 after their message, cancelled/rejected excluded. "Placed
 *                 after receiving", not "caused by".
 */
export type CampaignResults = {
  recipients: number;
  sent: number;
  delivered: number;
  failed: number;
  skipped: Record<string, number>;
  optedOutAfter: number;
  orders: { count: number; revenue: string };
};

export async function campaignResults(tenantId: string, campaignId: string): Promise<CampaignResults> {
  await getCampaign(tenantId, campaignId); // not found → throws, also across tenants
  return withTenant(tenantId, async (tx) => {
    const { rows: [m] } = await tx.execute<{
      recipients: number; sent: number; delivered: number; failed: number; opted_out_after: number;
    }>(sql`
      SELECT
        COUNT(*)::int AS recipients,
        COUNT(*) FILTER (WHERE s.status = 'sent')::int AS sent,
        COUNT(*) FILTER (WHERE s.status = 'sent' AND (
          (s.channel = 'email' AND EXISTS (SELECT 1 FROM email_events e
            WHERE e.provider_message_id = s.provider_message_id AND e.event_type = 'delivered'))
          OR (s.channel = 'whatsapp' AND EXISTS (SELECT 1 FROM whatsapp_messages w
            WHERE w.tenant_id = s.tenant_id AND w.provider_message_id = s.provider_message_id AND w.delivery_status IN ('delivered', 'read')))
        ))::int AS delivered,
        COUNT(*) FILTER (WHERE s.status = 'failed' OR (s.status = 'sent' AND (
          (s.channel = 'email' AND EXISTS (SELECT 1 FROM email_events e
            WHERE e.provider_message_id = s.provider_message_id AND e.event_type = 'bounced'))
          OR (s.channel = 'whatsapp' AND EXISTS (SELECT 1 FROM whatsapp_messages w
            WHERE w.tenant_id = s.tenant_id AND w.provider_message_id = s.provider_message_id AND w.delivery_status = 'failed'))
        )))::int AS failed,
        COUNT(*) FILTER (WHERE s.status = 'sent' AND (
          EXISTS (SELECT 1 FROM marketing_consents c
            WHERE c.id = s.consent_id AND c.status = 'withdrawn' AND c.withdrawn_at > s.sent_at)
          OR (s.channel = 'whatsapp' AND EXISTS (SELECT 1 FROM whatsapp_opt_outs x
            WHERE x.tenant_id = s.tenant_id AND x.wa_id = s.address AND x.created_at > s.sent_at))
        ))::int AS opted_out_after
      FROM marketing_sends s
      WHERE s.tenant_id = ${tenantId} AND s.campaign_id = ${campaignId}::uuid
    `);

    const { rows: skippedRows } = await tx.execute<{ reason: string; n: number }>(sql`
      SELECT COALESCE(skip_reason, 'unknown') AS reason, COUNT(*)::int AS n FROM marketing_sends
      WHERE tenant_id = ${tenantId} AND campaign_id = ${campaignId}::uuid AND status = 'skipped'
      GROUP BY 1
    `);

    const { rows: [o] } = await tx.execute<{ count: number; revenue: string | null }>(sql`
      SELECT COUNT(*)::int AS count, COALESCE(SUM(o.total), 0)::numeric(14,2)::text AS revenue
      FROM orders o
      WHERE o.tenant_id = ${tenantId} AND o.status NOT IN ('cancelled', 'rejected')
        AND EXISTS (SELECT 1 FROM marketing_sends s
          WHERE s.tenant_id = o.tenant_id AND s.campaign_id = ${campaignId}::uuid AND s.status = 'sent'
            AND s.phone = o.customer_phone
            AND o.placed_at >= s.sent_at AND o.placed_at < s.sent_at + interval '7 days')
    `);

    return {
      recipients: Number(m?.recipients ?? 0),
      sent: Number(m?.sent ?? 0),
      delivered: Number(m?.delivered ?? 0),
      failed: Number(m?.failed ?? 0),
      skipped: Object.fromEntries(skippedRows.map((r) => [r.reason, Number(r.n)])),
      optedOutAfter: Number(m?.opted_out_after ?? 0),
      orders: { count: Number(o?.count ?? 0), revenue: o?.revenue ?? "0.00" },
    };
  });
}
