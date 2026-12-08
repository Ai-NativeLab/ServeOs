import { randomBytes } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import type { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { toWhatsappId } from "@/lib/phone";
import { recordAuditEvent, type AuditFingerprint } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { offersOrderUpdates } from "@/server/whatsapp/sender";
// The shopper-facing sentence lives beside the checkout (no storefront
// dictionaries on this base); importing it here is what guarantees the wording
// stored is the wording shown.
import { checkoutMarketingCopy } from "@/app/checkout/checkout-marketing";
import { readMessagingSettings } from "./settings";
import { marketingConsents, type MarketingChannel } from "./schema";

type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** The wording a customer agrees to, both languages exactly as the checkout
 *  renders them side by side. */
export function consentWording(storeName: string, whatsapp: boolean): string {
  const c = checkoutMarketingCopy({ storeName, whatsapp });
  return `${c.en} — ${c.hintEn} | ${c.ar} — ${c.hintAr}`;
}

/** Can this store run WhatsApp marketing at all: a connected number on a plan
 *  with WhatsApp. Decides whether the box mentions WhatsApp. */
export async function marketingWhatsappOffered(tenantId: string): Promise<boolean> {
  return offersOrderUpdates(tenantId);
}

/**
 * The checkout's offers box was ticked: grant marketing consent on the order's
 * tx, one row per channel that can actually be used — WhatsApp when the store
 * can send it, email when an address was given. Nothing is recorded when the
 * store has campaigns off, for a POS sale, or for a chat order (the box is a
 * web checkout box). A grant refreshes an earlier row for the same address,
 * withdrawn or not: ticking the box again IS a fresh, explicit consent.
 */
export async function recordCheckoutConsent(
  tx: Tx,
  tenant: { id: string; name: string; country: string },
  order: { id: string; channel: string; customerPhone: string; customerEmail: string | null; customerId: string | null },
  audit: { fingerprint: AuditFingerprint } = { fingerprint: emptyFingerprint() },
): Promise<void> {
  if (order.channel !== "web") return;
  const settings = await readMessagingSettings(tx, tenant.id);
  if (!settings.marketingEnabled) return;

  const whatsapp = await marketingWhatsappOffered(tenant.id);
  const wording = consentWording(tenant.name, whatsapp);
  const targets: { channel: MarketingChannel; address: string }[] = [];
  if (order.customerEmail?.trim()) targets.push({ channel: "email", address: order.customerEmail.trim().toLowerCase() });
  const waId = whatsapp ? toWhatsappId(order.customerPhone, tenant.country) : null;
  if (waId) targets.push({ channel: "whatsapp", address: waId });

  const now = new Date();
  for (const t of targets) {
    const [row] = await tx.insert(marketingConsents).values({
      tenantId: tenant.id, channel: t.channel, address: t.address, phone: order.customerPhone,
      customerId: order.customerId, orderId: order.id, status: "granted", wording, locale: "en+ar",
      source: "checkout", grantedAt: now, unsubscribeToken: randomBytes(24).toString("base64url"),
    }).onConflictDoUpdate({
      target: [marketingConsents.tenantId, marketingConsents.channel, marketingConsents.address],
      set: {
        status: "granted", wording, locale: "en+ar", source: "checkout", grantedAt: now, phone: order.customerPhone,
        orderId: order.id, customerId: order.customerId ?? sql`${marketingConsents.customerId}`,
        withdrawnAt: null, withdrawnVia: null,
      },
    }).returning({ id: marketingConsents.id });
    await recordAuditEvent(
      { tenantId: tenant.id, actorUserId: null, fingerprint: audit.fingerprint },
      {
        action: "marketing.consent_granted", entityType: "marketing_consent", entityId: row.id,
        summary: `Marketing consent on ${t.channel} given at checkout`,
        metadata: { channel: t.channel, orderId: order.id, wording, source: "checkout" }, actorType: "customer",
      },
      tx,
    );
  }
}

/** Withdraws one address's marketing consent on the caller's tenant tx.
 *  Returns false when there was nothing granted to withdraw. */
export async function withdrawConsent(
  tx: Tx, tenantId: string, channel: MarketingChannel, address: string, via: "email_link" | "whatsapp_stop",
): Promise<boolean> {
  const [row] = await tx.update(marketingConsents)
    .set({ status: "withdrawn", withdrawnAt: new Date(), withdrawnVia: via })
    .where(and(
      eq(marketingConsents.tenantId, tenantId), eq(marketingConsents.channel, channel),
      eq(marketingConsents.address, address), eq(marketingConsents.status, "granted"),
    ))
    .returning({ id: marketingConsents.id });
  if (!row) return false;
  await recordAuditEvent(
    { tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
    {
      action: "marketing.consent_withdrawn", entityType: "marketing_consent", entityId: row.id,
      summary: `Marketing consent on ${channel} withdrawn (${via})`, metadata: { channel, via }, actorType: "customer",
    },
    tx,
  );
  return true;
}

export type UnsubscribeResult = { status: "unsubscribed" | "already"; channel: MarketingChannel } | { status: "unknown" };

/** The one-click unsubscribe link: no login, the token is the credential, and
 *  the store comes from the host it was opened on. */
export async function unsubscribeByToken(tenantId: string, token: string): Promise<UnsubscribeResult> {
  if (!token || token.length > 200) return { status: "unknown" };
  return withTenant(tenantId, async (tx) => {
    const [row] = await tx.select().from(marketingConsents)
      .where(and(eq(marketingConsents.tenantId, tenantId), eq(marketingConsents.unsubscribeToken, token))).limit(1);
    if (!row) return { status: "unknown" } as const;
    const withdrawn = await withdrawConsent(tx, tenantId, row.channel, row.address, "email_link");
    return { status: withdrawn ? "unsubscribed" : "already", channel: row.channel } as const;
  });
}

/** Opted-in counts for the dashboard: granted consents, minus WhatsApp numbers
 *  that have since said stop (they cannot be messaged either way). */
export async function consentCounts(tenantId: string): Promise<Record<MarketingChannel, number>> {
  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ channel: MarketingChannel; n: number }>(sql`
      SELECT c.channel, COUNT(*)::int AS n FROM marketing_consents c
      WHERE c.tenant_id = ${tenantId} AND c.status = 'granted'
        AND NOT (c.channel = 'whatsapp' AND EXISTS (
          SELECT 1 FROM whatsapp_opt_outs o WHERE o.tenant_id = c.tenant_id AND o.wa_id = c.address))
      GROUP BY c.channel
    `);
    const out: Record<MarketingChannel, number> = { email: 0, whatsapp: 0 };
    for (const r of rows) out[r.channel] = Number(r.n);
    return out;
  });
}
