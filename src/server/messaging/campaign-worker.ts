import { and, eq, gt, inArray, sql, count } from "drizzle-orm";
import { db } from "@/db/client";
import { withTenant } from "@/db/with-tenant";
import { buildTenantUrl } from "@/lib/urls";
import { tenants } from "@/server/tenancy/schema";
import { recordAuditEvent } from "@/server/audit/service";
import { emptyFingerprint } from "@/server/audit/fingerprint";
import { hasFeature, reserveUsage, refundUsage } from "@/server/entitlements";
import { defaultSender } from "@/server/email/sender";
import { EmailNotConfiguredError, type EmailProvider } from "@/server/email/provider";
import { whatsappMessages, type WhatsappAccount } from "@/server/whatsapp/schema";
import { activeAccounts, defaultAccountOf } from "@/server/whatsapp/sender";
import { isOptedOut } from "@/server/whatsapp/opt-out";
import type { WhatsAppProvider } from "@/server/whatsapp/provider";
import { readMessagingSettings } from "./settings";
import { parseSegment, resolveSegment } from "./segments";
import { campaignTemplate } from "./campaigns";
import { renderCampaignEmail } from "./campaign-render";
import { marketingCampaigns, marketingConsents, marketingSends, type MarketingCampaign, type MarketingSend } from "./schema";

/** Rows claimed per tenant per pass. */
const BATCH = 50;
/** A claim holds rows this long; a crashed pass's rows come back after it. */
const LEASE_MS = 5 * 60 * 1000;
/** A send that fails is retried this many times in all, from five minutes, doubling. */
export const CAMPAIGN_MAX_ATTEMPTS = 5;
const RETRY_BASE_MS = 5 * 60 * 1000;
const CONFIG_RETRY_MS = 15 * 60 * 1000;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_BUDGET_MS = 120 * 1000;

/** The store's local wall-clock hour and minute. */
function localTime(now: Date, timeZone: string): { h: number; m: number } {
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(now);
  const h = Number(parts.find((p) => p.type === "hour")?.value ?? 0);
  const m = Number(parts.find((p) => p.type === "minute")?.value ?? 0);
  return { h, m };
}

/** [start, end) in local hours, wrapping midnight when start > end. Equal
 *  start and end means no quiet hours. */
export function inQuietHours(now: Date, timeZone: string, start: number, end: number): boolean {
  if (start === end) return false;
  const { h } = localTime(now, timeZone);
  return start < end ? h >= start && h < end : h >= start || h < end;
}

type Sender = Pick<WhatsAppProvider, "send">;
type Result = { sent: number; skipped: number; failed: number };

/**
 * THE CAMPAIGN SEND (#229), run by the five-minute notifications worker.
 *
 * Per tenant: (1) a scheduled campaign whose time has come is MATERIALISED —
 * its segment resolved once into `marketing_sends`, one queued row per
 * address; (2) outside the store's quiet hours, a batch of queued rows is
 * claimed (FOR UPDATE SKIP LOCKED, under a lease) and each one is checked
 * AGAIN at the moment of sending, in this order, every refusal recorded:
 *
 *   consent no longer granted → `no_consent`;  WhatsApp STOP → `opted_out`;
 *   over the per-recipient cap → `frequency_cap`;  WhatsApp not on the plan,
 *   no number, or the template no longer an approved marketing one →
 *   `feature_unavailable` / `account_unlinked` / `template_unavailable`;
 *   no monthly allowance left → `plan_limit` (reserved atomically, one unit
 *   per message, before the provider is called).
 *
 * Quiet hours are not a skip: the rows simply stay queued until they end.
 * A store with no scheduled or sending campaign is untouched.
 */
export async function drainCampaigns(
  deps: { email: EmailProvider; whatsapp: Sender },
  opts: { now?: Date; batchSize?: number; budgetMs?: number } = {},
): Promise<Result> {
  const now = opts.now ?? new Date();
  const deadline = Date.now() + (opts.budgetMs ?? DEFAULT_BUDGET_MS);
  const total: Result = { sent: 0, skipped: 0, failed: 0 };
  const allTenants = await db.select().from(tenants);
  for (const t of allTenants) {
    if (Date.now() > deadline) break;
    const r = await drainTenant(t, deps, now, opts.batchSize ?? BATCH);
    total.sent += r.sent; total.skipped += r.skipped; total.failed += r.failed;
  }
  return total;
}

type TenantRow = typeof tenants.$inferSelect;

async function drainTenant(t: TenantRow, deps: { email: EmailProvider; whatsapp: Sender }, now: Date, batch: number): Promise<Result> {
  const result: Result = { sent: 0, skipped: 0, failed: 0 };
  const active = await withTenant(t.id, (tx) => tx.select().from(marketingCampaigns).where(and(
    eq(marketingCampaigns.tenantId, t.id), inArray(marketingCampaigns.status, ["scheduled", "sending"]),
  )));
  if (active.length === 0) return result;

  for (const c of active) {
    if (c.status === "scheduled" && c.scheduledFor && c.scheduledFor.getTime() <= now.getTime()) await materialise(t.id, c, now);
  }

  const settings = await withTenant(t.id, (tx) => readMessagingSettings(tx, t.id));
  if (!inQuietHours(now, t.timezone, settings.quietStartHour, settings.quietEndHour)) {
    const claimed = await claim(t.id, now, batch);
    if (claimed.length > 0) {
      const campaigns = new Map((await withTenant(t.id, (tx) => tx.select().from(marketingCampaigns)
        .where(inArray(marketingCampaigns.id, [...new Set(claimed.map((r) => r.campaignId))])))).map((c) => [c.id, c]));
      const counts = new Map<string, Result>();
      const ctx = new SendContext(t, deps, now, settings.frequencyCapPerWeek);
      for (const row of claimed) {
        const campaign = campaigns.get(row.campaignId);
        if (!campaign) continue;
        const outcome = await ctx.process(row, campaign);
        const c = counts.get(campaign.id) ?? { sent: 0, skipped: 0, failed: 0 };
        if (outcome === "sent") { c.sent++; result.sent++; }
        if (outcome === "skipped") { c.skipped++; result.skipped++; }
        if (outcome === "failed") { c.failed++; result.failed++; }
        counts.set(campaign.id, c);
      }
      await withTenant(t.id, async (tx) => {
        for (const [campaignId, c] of counts) {
          await recordAuditEvent(
            { tenantId: t.id, actorUserId: null, fingerprint: emptyFingerprint() },
            {
              action: "marketing.campaign_batch_sent", entityType: "marketing_campaign", entityId: campaignId,
              summary: `Campaign batch: ${c.sent} sent, ${c.skipped} skipped, ${c.failed} failed`, metadata: { ...c }, actorType: "system",
            },
            tx,
          );
        }
      });
    }
  }

  await completeFinished(t.id, now);
  return result;
}

/** Resolves the segment ONCE and queues one row per address. Guarded, so two
 *  overlapping passes cannot both start the same campaign. */
async function materialise(tenantId: string, c: MarketingCampaign, now: Date): Promise<void> {
  const recipients = await resolveSegment(tenantId, c.channel, parseSegment(c.segment), now);
  await withTenant(tenantId, async (tx) => {
    const [started] = await tx.update(marketingCampaigns)
      .set({ status: "sending", startedAt: now, recipientCount: recipients.length })
      .where(and(eq(marketingCampaigns.id, c.id), eq(marketingCampaigns.status, "scheduled")))
      .returning({ id: marketingCampaigns.id });
    if (!started) return;
    for (let i = 0; i < recipients.length; i += 500) {
      await tx.insert(marketingSends).values(recipients.slice(i, i + 500).map((r) => ({
        tenantId, campaignId: c.id, channel: c.channel, consentId: r.consentId, address: r.address, phone: r.phone, nextAttemptAt: now,
      }))).onConflictDoNothing();
    }
    await recordAuditEvent(
      { tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
      {
        action: "marketing.campaign_started", entityType: "marketing_campaign", entityId: c.id,
        summary: `Campaign "${c.name}" started: ${recipients.length} recipients`, metadata: { recipients: recipients.length }, actorType: "system",
      },
      tx,
    );
  });
}

async function claim(tenantId: string, now: Date, batch: number): Promise<MarketingSend[]> {
  return withTenant(tenantId, async (tx) => {
    const { rows } = await tx.execute<{ id: string }>(sql`
      UPDATE marketing_sends SET next_attempt_at = ${new Date(now.getTime() + LEASE_MS).toISOString()}::timestamptz
      WHERE id IN (
        SELECT s.id FROM marketing_sends s JOIN marketing_campaigns c ON c.id = s.campaign_id
        WHERE s.tenant_id = ${tenantId} AND s.status = 'queued' AND c.status = 'sending'
          AND s.next_attempt_at <= ${now.toISOString()}::timestamptz
        ORDER BY s.created_at, s.id
        FOR UPDATE OF s SKIP LOCKED
        LIMIT ${batch}
      )
      RETURNING id
    `);
    if (rows.length === 0) return [];
    return tx.select().from(marketingSends).where(inArray(marketingSends.id, rows.map((r) => r.id))).orderBy(marketingSends.createdAt, marketingSends.id);
  });
}

async function completeFinished(tenantId: string, now: Date): Promise<void> {
  await withTenant(tenantId, async (tx) => {
    const sending = await tx.select().from(marketingCampaigns)
      .where(and(eq(marketingCampaigns.tenantId, tenantId), eq(marketingCampaigns.status, "sending")));
    for (const c of sending) {
      const [{ value }] = await tx.select({ value: count() }).from(marketingSends)
        .where(and(eq(marketingSends.campaignId, c.id), eq(marketingSends.status, "queued")));
      if (Number(value) > 0) continue;
      const [done] = await tx.update(marketingCampaigns).set({ status: "completed", completedAt: now })
        .where(and(eq(marketingCampaigns.id, c.id), eq(marketingCampaigns.status, "sending"))).returning({ id: marketingCampaigns.id });
      if (!done) continue;
      await recordAuditEvent(
        { tenantId, actorUserId: null, fingerprint: emptyFingerprint() },
        {
          action: "marketing.campaign_completed", entityType: "marketing_campaign", entityId: c.id,
          summary: `Campaign "${c.name}" finished sending`, metadata: {}, actorType: "system",
        },
        tx,
      );
    }
  });
}

/** Per-pass caches and the per-recipient decision. */
class SendContext {
  private whatsappEntitled: boolean | null = null;
  private account: WhatsappAccount | null | undefined = undefined;
  private templates = new Map<string, Awaited<ReturnType<typeof campaignTemplate>>>();
  private emailDown: string | null = null;

  constructor(
    private readonly tenant: TenantRow,
    private readonly deps: { email: EmailProvider; whatsapp: Sender },
    private readonly now: Date,
    private readonly capPerWeek: number,
  ) {}

  async process(row: MarketingSend, campaign: MarketingCampaign): Promise<"sent" | "skipped" | "failed" | "deferred"> {
    const t = this.tenant;
    // Consent, opt-out and the cap — all re-read now, not trusted from the queue.
    const gate = await withTenant(t.id, async (tx) => {
      const [consent] = await tx.select().from(marketingConsents).where(and(
        eq(marketingConsents.id, row.consentId), eq(marketingConsents.address, row.address), eq(marketingConsents.channel, row.channel),
      )).limit(1);
      if (!consent || consent.status !== "granted") return { skip: "no_consent", consent: null } as const;
      if (row.channel === "whatsapp" && (await isOptedOut(tx, t.id, row.address))) return { skip: "opted_out", consent: null } as const;
      const [{ value }] = await tx.select({ value: count() }).from(marketingSends).where(and(
        eq(marketingSends.tenantId, t.id), eq(marketingSends.channel, row.channel), eq(marketingSends.address, row.address),
        eq(marketingSends.status, "sent"), gt(marketingSends.sentAt, new Date(this.now.getTime() - WEEK_MS)),
      ));
      if (Number(value) >= this.capPerWeek) return { skip: "frequency_cap", consent: null } as const;
      return { skip: null, consent } as const;
    });
    if (gate.skip !== null || !gate.consent) return this.skip(row, gate.skip ?? "no_consent");

    let account: WhatsappAccount | null = null;
    let template: Awaited<ReturnType<typeof campaignTemplate>> = null;
    if (row.channel === "whatsapp") {
      if (this.whatsappEntitled === null) this.whatsappEntitled = await hasFeature(t.id, "whatsapp").catch(() => false);
      if (!this.whatsappEntitled) return this.skip(row, "feature_unavailable");
      if (this.account === undefined) this.account = defaultAccountOf(await activeAccounts(t.id));
      account = this.account;
      if (!account) return this.skip(row, "account_unlinked");
      if (!this.templates.has(campaign.id)) {
        this.templates.set(campaign.id, await campaignTemplate(t.id, campaign.templateName, campaign.templateLanguage));
      }
      template = this.templates.get(campaign.id) ?? null;
      if (!template) return this.skip(row, "template_unavailable");
    } else if (this.emailDown) {
      return this.defer(row, this.emailDown);
    }

    // The plan's monthly allowance: one unit, reserved before anything leaves.
    if ((await reserveUsage(t.id, "messages", 1)) === 0) return this.skip(row, "plan_limit");

    try {
      let providerMessageId: string;
      if (row.channel === "email") {
        const unsubscribeUrl = buildTenantUrl(t.slug, `/unsubscribe/${gate.consent.unsubscribeToken}`);
        providerMessageId = (await this.deps.email.send({
          from: defaultSender(),
          replyTo: t.contactEmail ?? undefined,
          to: row.address,
          subject: campaign.emailSubject ?? "",
          html: renderCampaignEmail({
            storeName: t.name, body: campaign.emailBody ?? "", unsubscribeUrl, locale: t.defaultLocale === "ar" ? "ar" : "en",
          }),
          idempotencyKey: row.id,
          headers: { "List-Unsubscribe": `<${unsubscribeUrl}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
        })).providerMessageId;
      } else {
        providerMessageId = await this.deps.whatsapp.send(account!, row.address, {
          kind: "template", name: template!.name, language: template!.language, bodyParams: campaign.templateParams,
        });
      }
      await withTenant(t.id, async (tx) => {
        await tx.update(marketingSends).set({ status: "sent", providerMessageId, sentAt: this.now, lastError: null })
          .where(eq(marketingSends.id, row.id));
        if (row.channel === "whatsapp") {
          // Logged like every outbound message, so Meta's delivery callbacks
          // (ingest.ts) stamp it and the campaign's results can read them.
          await tx.insert(whatsappMessages).values({
            tenantId: t.id, waId: row.address, direction: "outbound", providerMessageId,
            payload: { kind: "marketing", campaignId: campaign.id, template: template!.name },
          }).onConflictDoNothing({ target: whatsappMessages.providerMessageId });
        }
      });
      return "sent";
    } catch (e) {
      // Nothing left, so the unit goes back; a retry reserves its own.
      await refundUsage(t.id, "messages", 1);
      if (e instanceof EmailNotConfiguredError) {
        this.emailDown = e.message;
        return this.defer(row, e.message);
      }
      return this.fail(row, e);
    }
  }

  private async skip(row: MarketingSend, reason: string): Promise<"skipped"> {
    await withTenant(this.tenant.id, (tx) => tx.update(marketingSends).set({ status: "skipped", skipReason: reason })
      .where(eq(marketingSends.id, row.id)));
    return "skipped";
  }

  /** A deployment problem, not this message's: wait without spending an attempt. */
  private async defer(row: MarketingSend, why: string): Promise<"deferred"> {
    await withTenant(this.tenant.id, (tx) => tx.update(marketingSends)
      .set({ nextAttemptAt: new Date(this.now.getTime() + CONFIG_RETRY_MS), lastError: why })
      .where(eq(marketingSends.id, row.id)));
    return "deferred";
  }

  private async fail(row: MarketingSend, e: unknown): Promise<"failed" | "deferred"> {
    const attempts = row.attempts + 1;
    const lastError = (e instanceof Error ? e.message : String(e)).slice(0, 200);
    const exhausted = attempts >= CAMPAIGN_MAX_ATTEMPTS;
    await withTenant(this.tenant.id, (tx) => tx.update(marketingSends).set({
      attempts, lastError,
      ...(exhausted
        ? { status: "failed" as const }
        : { nextAttemptAt: new Date(this.now.getTime() + RETRY_BASE_MS * 2 ** (attempts - 1)) }),
    }).where(eq(marketingSends.id, row.id)));
    return exhausted ? "failed" : "deferred";
  }
}
