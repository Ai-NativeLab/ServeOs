import { withTenant } from "@/db/with-tenant";
import { getTenantById, isTenantServable } from "@/server/tenancy/service";
import { hasFeature } from "@/server/entitlements/service";
import { verifyWebhookSignature } from "./signature";
import { parseWebhook, parseTemplateUpdates, type TemplateUpdate } from "./payload";
import { recordTemplateStatus } from "./templates";
import { eq } from "drizzle-orm";
import { resolveAccount, recordInbound } from "./routing";
import { whatsappMessages } from "./schema";
import { handleInbound } from "./runner";
import { CloudApiProvider } from "./cloud-api-provider";
import type { WhatsAppProvider } from "./provider";

export class WebhookSignatureError extends Error {
  constructor() { super("invalid webhook signature"); }
}

function appSecret(): string {
  const s = process.env.WHATSAPP_APP_SECRET;
  if (!s) throw new Error("WHATSAPP_APP_SECRET is not set");
  return s;
}

/**
 * Verifies, then fans out. Every entry is resolved to its OWN tenant: a single
 * Meta POST can batch entries belonging to different tenants, so resolving once
 * per request would process one tenant's message under another's RLS context.
 */
export async function ingestWebhook(
  rawBody: string,
  signature: string | null,
  provider: WhatsAppProvider = new CloudApiProvider(),
): Promise<{ accepted: number; skipped: number }> {
  if (!verifyWebhookSignature(rawBody, signature, appSecret())) throw new WebhookSignatureError();

  let parsed;
  let templateUpdates: TemplateUpdate[];
  try {
    const json = JSON.parse(rawBody);
    parsed = parseWebhook(json);
    templateUpdates = parseTemplateUpdates(json);
  } catch {
    return { accepted: 0, skipped: 0 };
  }

  let accepted = 0;
  let skipped = 0;

  for (const msg of parsed.messages) {
    const account = await resolveAccount(msg.phoneNumberId);
    if (!account) { skipped++; continue; }

    const tenant = await getTenantById(account.tenantId);
    if (!tenant || !isTenantServable(tenant)) { skipped++; continue; }
    if (!(await hasFeature(account.tenantId, "whatsapp"))) { skipped++; continue; }

    const fresh = await withTenant(account.tenantId, (tx) => recordInbound(account, msg, tx));
    if (fresh) {
      accepted++;
      await handleInbound(account, msg, provider);
    } else {
      skipped++;
    }
  }

  // Status callbacks never touch conversation state — they only stamp the
  // delivery state onto the logged outbound message (Phase 3).
  for (const st of parsed.statuses) {
    const account = await resolveAccount(st.phoneNumberId);
    if (!account) continue;
    await withTenant(account.tenantId, (tx) =>
      tx.update(whatsappMessages)
        .set({ deliveryStatus: st.status })
        .where(eq(whatsappMessages.providerMessageId, st.providerMessageId)));
  }

  // Template review outcomes (#98): Meta approving, pausing or disabling a
  // utility template is what turns the out-of-window status path on and off.
  for (const u of templateUpdates) {
    await recordTemplateStatus(u.wabaId, { ...u, at: u.at ? new Date(u.at * 1000) : null });
  }

  return { accepted, skipped };
}
