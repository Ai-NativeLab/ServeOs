import { and, eq } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { whatsappAccounts, whatsappTemplates, type WhatsappAccount, type WhatsappTemplate } from "./schema";
import type { WhatsAppProvider } from "./provider";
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
  /** When Meta says it happened (the webhook entry's own time). Absent means
   *  "now". Meta redelivers and reorders webhooks; this is what makes both
   *  harmless — see `applyStatus`. */
  at?: Date | null;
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

type Tx = Parameters<Parameters<typeof withTenant>[1]>[0];

/**
 * Writes one status observation for one account's template, on the caller's
 * tenant tx. Returns whether anything changed.
 *
 * ORDER-SAFE AND IDEMPOTENT: an observation is applied only when it is NEWER
 * than the one already stored (`statusAt`). So a webhook Meta delivers twice is
 * a no-op the second time, and an old PAUSED that arrives after a newer
 * APPROVED cannot switch the template back off. An unchanged status only
 * advances the clock; it is not audited.
 */
async function applyStatus(
  tx: Tx,
  account: { id: string; tenantId: string },
  obs: {
    name: string; language: string; status: string; at: Date; templateId: string | null; reason: string | null; source: string;
    /** #229: only a sync carries these; a webhook leaves them as they were. */
    category?: string; bodyText?: string;
  },
  current: WhatsappTemplate | undefined,
): Promise<boolean> {
  if (current?.statusAt && obs.at.getTime() <= current.statusAt.getTime()) return false;

  const extra = {
    ...(obs.category ? { category: obs.category.trim().toLowerCase() } : {}),
    ...(obs.bodyText !== undefined ? { bodyText: obs.bodyText } : {}),
  };
  const changed = current?.status !== obs.status;
  const previousStatus = changed ? (current?.status ?? null) : (current?.previousStatus ?? null);
  const [row] = await tx.insert(whatsappTemplates).values({
    tenantId: account.tenantId, accountId: account.id, name: obs.name, language: obs.language,
    status: obs.status, previousStatus, metaTemplateId: obs.templateId, reason: obs.reason, statusAt: obs.at, ...extra,
  }).onConflictDoUpdate({
    target: [whatsappTemplates.accountId, whatsappTemplates.name, whatsappTemplates.language],
    set: {
      status: obs.status, previousStatus, statusAt: obs.at, updatedAt: new Date(),
      metaTemplateId: obs.templateId ?? current?.metaTemplateId ?? null, reason: obs.reason, ...extra,
    },
  }).returning();
  if (!changed) return false;

  await recordAuditEvent(
    { tenantId: account.tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
    {
      action: "whatsapp.template_status_changed",
      entityType: "whatsapp_template",
      entityId: row.id,
      summary: `WhatsApp template "${obs.name}" (${obs.language}) is now ${obs.status}`,
      metadata: { before: current?.status ?? null, after: obs.status, source: obs.source, reason: obs.reason },
      actorType: "system",
    },
    tx,
  );
  return true;
}

/**
 * Applies one template status event from Meta's webhook to every ACTIVE
 * account on that WhatsApp business account. Returns how many accounts it
 * changed — 0 for a business account nobody here has connected (a normal thing
 * to receive, not an error), and 0 for a redelivered or out-of-date event.
 */
export async function recordTemplateStatus(wabaId: string, update: TemplateStatusUpdate): Promise<number> {
  // Control-plane read: the webhook names a WABA, and the tenant is what we are
  // trying to find. Every write below is then tenant-scoped.
  const accounts = await db.select().from(whatsappAccounts)
    .where(and(eq(whatsappAccounts.wabaId, wabaId), eq(whatsappAccounts.status, "active")));
  const language = canonicalLanguage(update.language);
  const at = update.at ?? new Date();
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
      return applyStatus(tx, account, {
        name: update.name, language, status, at,
        templateId: update.templateId, reason: update.reason, source: `webhook:${update.event}`,
      }, current);
    });
    if (changed) touched++;
  }
  return touched;
}

/**
 * Reads the account's templates from Meta and makes the stored state match —
 * the answer to "what if the webhook never came": a template approved before
 * the number was connected, a reconnect, or a missed delivery. Run when a
 * number is linked and on the settings page's "Refresh" button.
 *
 * Meta's list is a snapshot of NOW, so it is stamped with the current time and
 * outranks any older webhook that straggles in afterwards. A stored template
 * that Meta no longer lists is marked `deleted`. Returns how many changed.
 */
export async function syncTemplates(
  account: WhatsappAccount, provider: Pick<WhatsAppProvider, "listTemplates">,
): Promise<number> {
  const remote = await provider.listTemplates(account);
  const at = new Date();
  const key = (name: string, language: string) => `${name}\u0000${language}`;
  const listed = new Map(remote.map((t) => [key(t.name, canonicalLanguage(t.language)), t]));

  return withTenant(account.tenantId, async (tx) => {
    const stored = await tx.select().from(whatsappTemplates).where(eq(whatsappTemplates.accountId, account.id));
    const byKey = new Map(stored.map((r) => [key(r.name, r.language), r]));
    let changed = 0;

    for (const [k, t] of listed) {
      const ok = await applyStatus(tx, account, {
        name: t.name, language: canonicalLanguage(t.language), status: t.status.trim().toLowerCase(), at,
        templateId: t.id, reason: null, source: "sync", category: t.category, bodyText: t.bodyText,
      }, byKey.get(k));
      if (ok) changed++;
    }
    for (const r of stored) {
      if (listed.has(key(r.name, r.language)) || r.status === "deleted") continue;
      const ok = await applyStatus(tx, account, {
        name: r.name, language: r.language, status: "deleted", at,
        templateId: r.metaTemplateId, reason: null, source: "sync",
      }, r);
      if (ok) changed++;
    }
    return changed;
  });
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

/** How many positional variables ({{1}}, {{2}}, …) a template body takes. */
export function templateParamCount(bodyText: string | null | undefined): number {
  let max = 0;
  for (const m of (bodyText ?? "").matchAll(/\{\{\s*(\d+)\s*\}\}/g)) max = Math.max(max, Number(m[1]));
  return max;
}

/**
 * The templates a CAMPAIGN may use on this account (#229): approved by Meta and
 * in the MARKETING category. A utility template must never carry an offer —
 * Meta re-categorises or rejects that, and it misrepresents the message.
 */
export async function listApprovedMarketingTemplates(
  tenantId: string, accountId: string,
): Promise<{ name: string; language: string; bodyText: string | null; paramCount: number }[]> {
  const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappTemplates).where(and(
    eq(whatsappTemplates.accountId, accountId),
    eq(whatsappTemplates.status, "approved"),
    eq(whatsappTemplates.category, "marketing"),
  )).orderBy(whatsappTemplates.name, whatsappTemplates.language));
  return rows.map((r) => ({ name: r.name, language: r.language, bodyText: r.bodyText, paramCount: templateParamCount(r.bodyText) }));
}
