import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { whatsappAccounts, whatsappTemplates, type WhatsappTemplate } from "./schema";
import type { AnnouncedStatus } from "./status-updates";

/**
 * Utility templates for order-status messages OUTSIDE Meta's 24h window (#98).
 *
 * WHICH template announces which status is deployment configuration: ServeOS
 * submits the same small set of templates to every connected WhatsApp business
 * account, so the names are platform-wide and read from the environment —
 *
 *   WHATSAPP_TEMPLATE_ORDER_CONFIRMED         (default `order_confirmed`)
 *   WHATSAPP_TEMPLATE_ORDER_READY             (default `order_ready`)
 *   WHATSAPP_TEMPLATE_ORDER_OUT_FOR_DELIVERY  (default `order_out_for_delivery`)
 *   WHATSAPP_TEMPLATE_LANGUAGE                (default `en`)
 *
 * WHETHER one may be sent is per-account state: Meta reviews each template per
 * business account and can pause or disable it later. That state lives in
 * `whatsapp_templates`, written only from Meta's
 * `message_template_status_update` webhook (`recordTemplateStatus`).
 *
 * THE BODY CONTRACT every such template must follow, because the worker fills
 * positional variables blind:  {{1}} = order number,  {{2}} = store name.
 * e.g. "Your order #{{1}} from {{2}} is confirmed."
 */
const TEMPLATE_ENV: Record<AnnouncedStatus, { key: string; fallback: string }> = {
  confirmed: { key: "WHATSAPP_TEMPLATE_ORDER_CONFIRMED", fallback: "order_confirmed" },
  ready: { key: "WHATSAPP_TEMPLATE_ORDER_READY", fallback: "order_ready" },
  out_for_delivery: { key: "WHATSAPP_TEMPLATE_ORDER_OUT_FOR_DELIVERY", fallback: "order_out_for_delivery" },
};

export const STATUS_TEMPLATE_EVENTS = Object.keys(TEMPLATE_ENV) as AnnouncedStatus[];

/** `en-us` / `EN_us` / `en_US` → `en_US`; `AR` → `ar`. Meta's send API wants
 *  the underscore form, and its webhooks have used both separators. */
export function canonicalLanguage(code: string): string {
  const [lang, region] = code.trim().split(/[-_]/);
  return region ? `${lang.toLowerCase()}_${region.toUpperCase()}` : lang.toLowerCase();
}

export function statusTemplateConfig(event: string | null): { name: string; language: string } | null {
  const entry = event ? TEMPLATE_ENV[event as AnnouncedStatus] : undefined;
  if (!entry) return null;
  return {
    name: process.env[entry.key]?.trim() || entry.fallback,
    language: canonicalLanguage(process.env.WHATSAPP_TEMPLATE_LANGUAGE?.trim() || "en"),
  };
}

export type TemplateStatusUpdate = {
  name: string;
  language: string;
  /** Meta's event, as sent: APPROVED, REJECTED, PAUSED, DISABLED, … */
  event: string;
  templateId: string | null;
  reason: string | null;
};

/** Events that say nothing about whether the template can be sent — it stays
 *  exactly as sendable as it was, so they must not overwrite the status. */
const NON_STATUS_EVENTS = new Set(["flagged", "locked", "unlocked", "limit_exceeded"]);

function nextStatus(event: string, current: WhatsappTemplate | undefined): string | null {
  const e = event.trim().toLowerCase();
  if (NON_STATUS_EVENTS.has(e)) return null;
  if (e === "reinstated") return "approved";
  // "Restored to its previous status" — which Meta does not restate.
  if (e === "unarchived") return current?.status === "archived" ? (current.previousStatus ?? "pending") : null;
  return e;
}

/**
 * Applies one template status event from Meta to every ACTIVE account on that
 * WhatsApp business account. Returns how many accounts it touched — 0 for a
 * business account nobody here has connected, which is a normal thing to
 * receive and not an error.
 */
export async function recordTemplateStatus(wabaId: string, update: TemplateStatusUpdate): Promise<number> {
  // Control-plane read: the webhook names a WABA, and the tenant is what we are
  // trying to find. Every write below is then tenant-scoped.
  const accounts = await db.select().from(whatsappAccounts)
    .where(and(eq(whatsappAccounts.wabaId, wabaId), eq(whatsappAccounts.status, "active")));
  const language = canonicalLanguage(update.language);
  let touched = 0;

  for (const account of accounts) {
    const changed = await withTenant(account.tenantId, async (tx) => {
      const [current] = await tx.select().from(whatsappTemplates)
        .where(and(
          eq(whatsappTemplates.accountId, account.id),
          eq(whatsappTemplates.name, update.name),
          eq(whatsappTemplates.language, language),
        )).limit(1);

      const status = nextStatus(update.event, current);
      if (!status) return false;

      const [row] = await tx.insert(whatsappTemplates).values({
        tenantId: account.tenantId, accountId: account.id, name: update.name, language,
        status, previousStatus: current?.status ?? null,
        metaTemplateId: update.templateId, reason: update.reason,
      }).onConflictDoUpdate({
        target: [whatsappTemplates.accountId, whatsappTemplates.name, whatsappTemplates.language],
        set: {
          status, previousStatus: current?.status ?? null,
          metaTemplateId: update.templateId, reason: update.reason, updatedAt: new Date(),
        },
      }).returning();

      await recordAuditEvent(
        { tenantId: account.tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
        {
          action: "whatsapp.template_status_changed",
          entityType: "whatsapp_template",
          entityId: row.id,
          summary: `WhatsApp template "${update.name}" (${language}) is now ${status}`,
          metadata: { before: current?.status ?? null, after: status, event: update.event, reason: update.reason },
          actorType: "system",
        },
        tx,
      );
      return true;
    });
    if (changed) touched++;
  }
  return touched;
}

/**
 * The template to use for `event` on this account, or null when there is none
 * that Meta currently allows — the caller then skips honestly. An exact
 * language match wins; a configured bare language (`en`) also accepts a
 * regional variant of it (`en_US`), since that is how Meta names many of them.
 */
export async function findApprovedTemplate(
  tenantId: string, accountId: string, event: string | null,
): Promise<{ name: string; language: string } | null> {
  const cfg = statusTemplateConfig(event);
  if (!cfg) return null;

  const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappTemplates)
    .where(and(
      eq(whatsappTemplates.accountId, accountId),
      eq(whatsappTemplates.name, cfg.name),
      eq(whatsappTemplates.status, "approved"),
    )));
  const match = rows.find((r) => r.language === cfg.language)
    ?? (cfg.language.includes("_") ? undefined : rows.find((r) => r.language.split("_")[0] === cfg.language));
  return match ? { name: match.name, language: match.language } : null;
}

/** Template state for the dashboard: one entry per announced status. */
export async function listStatusTemplates(
  tenantId: string, accountId: string,
): Promise<{ event: AnnouncedStatus; name: string; language: string; status: string | null }[]> {
  const rows = await withTenant(tenantId, (tx) =>
    tx.select().from(whatsappTemplates).where(eq(whatsappTemplates.accountId, accountId)));
  return STATUS_TEMPLATE_EVENTS.map((event) => {
    const cfg = statusTemplateConfig(event)!;
    const row = rows.find((r) => r.name === cfg.name && r.language === cfg.language)
      ?? rows.find((r) => r.name === cfg.name && r.language.split("_")[0] === cfg.language);
    return { event, name: cfg.name, language: row?.language ?? cfg.language, status: row?.status ?? null };
  });
}
