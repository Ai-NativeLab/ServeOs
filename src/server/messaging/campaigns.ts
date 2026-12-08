import { and, desc, eq, inArray } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import { recordAuditEvent } from "@/server/audit/service";
import { authorize } from "@/server/rbac/authorize";
import { hasFeature, usageRemaining } from "@/server/entitlements";
import { getTenantById } from "@/server/tenancy";
import { activeAccounts, defaultAccountOf } from "@/server/whatsapp/sender";
import { listApprovedMarketingTemplates } from "@/server/whatsapp/templates";
import { getMessagingSettings, type MessagingActor } from "./settings";
import { countSegment, parseSegment, describeSegment, type Segment } from "./segments";
import { renderCampaignEmail, fillTemplateBody, isValidTemplateParam } from "./campaign-render";
import { MessagingError } from "./errors";
import { marketingCampaigns, marketingSends, type MarketingCampaign, type MarketingChannel } from "./schema";

/**
 * Campaigns (#229): an owner or manager writes one offer for one segment on one
 * channel, previews it, and sends it now or at a time. This module only writes
 * and schedules; `campaign-worker.ts` sends, and re-checks every rule at the
 * moment of sending. See docs/moai/specs/2026-12-09-customer-messaging-design.md.
 */
export type CampaignInput = {
  name: string;
  channel: MarketingChannel;
  segment: unknown;
  emailSubject?: string;
  emailBody?: string;
  templateName?: string;
  templateLanguage?: string;
  templateParams?: string[];
};

/** The store's MARKETING templates on its default number — what a WhatsApp
 *  campaign may choose from. Empty with no connected number. */
export async function listMarketingTemplates(tenantId: string) {
  const account = defaultAccountOf(await activeAccounts(tenantId));
  if (!account) return [];
  return listApprovedMarketingTemplates(tenantId, account.id);
}

/** The approved marketing template a WhatsApp campaign names, on the store's
 *  CURRENT default number — or null. Checked at create, schedule and send. */
export async function campaignTemplate(tenantId: string, name: string | null, language: string | null) {
  if (!name || !language) return null;
  return (await listMarketingTemplates(tenantId)).find((t) => t.name === name && t.language === language) ?? null;
}

async function validate(tenantId: string, input: CampaignInput) {
  const name = input.name?.trim() ?? "";
  if (!name || name.length > 120) throw new MessagingError("invalid_campaign", "Give the campaign a name (up to 120 characters).");
  let segment: Segment;
  try {
    segment = parseSegment(input.segment);
  } catch {
    throw new MessagingError("invalid_segment", "Choose who the campaign is for.");
  }
  if (input.channel === "email") {
    const subject = input.emailSubject?.trim() ?? "";
    const body = input.emailBody?.trim() ?? "";
    if (!subject || subject.length > 150) throw new MessagingError("invalid_campaign", "Write a subject (up to 150 characters).");
    if (!body || body.length > 5000) throw new MessagingError("invalid_campaign", "Write the message (up to 5,000 characters).");
    return { name, segment, emailSubject: subject, emailBody: body, templateName: null, templateLanguage: null, templateParams: [] as string[] };
  }
  if (input.channel === "whatsapp") {
    const t = await campaignTemplate(tenantId, input.templateName ?? null, input.templateLanguage ?? null);
    if (!t) throw new MessagingError("template_unavailable", "Choose an approved marketing template from your default WhatsApp number.");
    const params = (input.templateParams ?? []).map((p) => String(p).trim());
    if (params.length !== t.paramCount) throw new MessagingError("invalid_campaign", `This template needs ${t.paramCount} values.`);
    if (!params.every(isValidTemplateParam)) throw new MessagingError("invalid_campaign", "Template values cannot be empty or contain line breaks or tabs.");
    return { name, segment, emailSubject: null, emailBody: null, templateName: t.name, templateLanguage: t.language, templateParams: params };
  }
  throw new MessagingError("invalid_campaign", "Choose email or WhatsApp.");
}

async function requireCampaignsOn(tenantId: string) {
  if (!(await getMessagingSettings(tenantId)).marketingEnabled) {
    throw new MessagingError("marketing_disabled", "Campaigns are off for this store. Turn them on in Marketing first.");
  }
}

export async function createCampaign(actor: MessagingActor, input: CampaignInput): Promise<MarketingCampaign> {
  authorize(actor.roleKeys, "marketing:manage");
  await requireCampaignsOn(actor.tenantId);
  const v = await validate(actor.tenantId, input);
  return withTenant(actor.tenantId, async (tx) => {
    const [row] = await tx.insert(marketingCampaigns).values({
      tenantId: actor.tenantId, name: v.name, channel: input.channel, segment: v.segment as unknown as Record<string, unknown>,
      emailSubject: v.emailSubject, emailBody: v.emailBody,
      templateName: v.templateName, templateLanguage: v.templateLanguage, templateParams: v.templateParams,
      createdByUserId: actor.userId,
    }).returning();
    await recordAuditEvent(
      { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint },
      {
        action: "marketing.campaign_created", entityType: "marketing_campaign", entityId: row.id,
        summary: `Campaign "${v.name}" drafted (${input.channel}, ${describeSegment(v.segment)})`,
        metadata: { channel: input.channel, segment: v.segment, templateName: v.templateName }, actorType: "user",
      },
      tx,
    );
    return row;
  });
}

export async function listCampaigns(tenantId: string): Promise<MarketingCampaign[]> {
  return withTenant(tenantId, (tx) => tx.select().from(marketingCampaigns)
    .where(eq(marketingCampaigns.tenantId, tenantId)).orderBy(desc(marketingCampaigns.createdAt)));
}

export async function getCampaign(tenantId: string, id: string): Promise<MarketingCampaign> {
  const [row] = await withTenant(tenantId, (tx) => tx.select().from(marketingCampaigns)
    .where(and(eq(marketingCampaigns.tenantId, tenantId), eq(marketingCampaigns.id, id))).limit(1));
  if (!row) throw new MessagingError("not_found", "Campaign not found.");
  return row;
}

export type CampaignPreview = {
  campaign: MarketingCampaign;
  segmentLabel: string;
  recipients: number;
  allowance: { limit: number; used: number; remaining: number };
  /** WhatsApp only: Meta charges the merchant per delivered marketing message. */
  costWarning: string | null;
  warnings: string[];
  email: { subject: string; html: string } | null;
  whatsapp: { templateName: string; language: string; body: string | null } | null;
};

export async function previewCampaign(tenantId: string, id: string): Promise<CampaignPreview> {
  const campaign = await getCampaign(tenantId, id);
  const segment = parseSegment(campaign.segment);
  const [recipients, allowance, tenant] = await Promise.all([
    countSegment(tenantId, campaign.channel, segment),
    usageRemaining(tenantId, "messages"),
    getTenantById(tenantId),
  ]);
  const warnings: string[] = [];
  if (allowance.limit === 0) warnings.push("Your plan includes no monthly messages, so this campaign cannot be sent.");
  else if (recipients > allowance.remaining) {
    warnings.push(`Your plan allows only ${allowance.remaining} of ${recipients} more messages this month; the rest will be skipped.`);
  }
  let whatsapp: CampaignPreview["whatsapp"] = null;
  let costWarning: string | null = null;
  if (campaign.channel === "whatsapp") {
    const t = await campaignTemplate(tenantId, campaign.templateName, campaign.templateLanguage);
    if (!t) warnings.push("The template is no longer an approved marketing template on your default number.");
    whatsapp = {
      templateName: campaign.templateName ?? "", language: campaign.templateLanguage ?? "",
      body: fillTemplateBody(t?.bodyText ?? null, campaign.templateParams),
    };
    costWarning = `Meta bills your WhatsApp Business account for each marketing message delivered — about ${recipients} marketing message${recipients === 1 ? "" : "s"} here. Rates depend on each recipient's country; see Meta's pricing page.`;
  }
  const email = campaign.channel === "email"
    ? {
        subject: campaign.emailSubject ?? "",
        html: renderCampaignEmail({
          storeName: tenant?.name ?? "", body: campaign.emailBody ?? "", unsubscribeUrl: "#unsubscribe",
          locale: tenant?.defaultLocale === "ar" ? "ar" : "en",
        }),
      }
    : null;
  return { campaign, segmentLabel: describeSegment(segment), recipients, allowance, costWarning, warnings, email, whatsapp };
}

/**
 * Send now (no `at`) or at a time. Refused when it could not go out at all:
 * campaigns off, a plan with no monthly messages, no recipients, or — for
 * WhatsApp — no WhatsApp on the plan, no connected number, or a template that
 * is no longer an approved marketing one. Quiet hours are not a refusal: the
 * worker waits them out.
 */
export async function scheduleCampaign(actor: MessagingActor, id: string, opts: { at?: Date; now?: Date } = {}): Promise<MarketingCampaign> {
  authorize(actor.roleKeys, "marketing:manage");
  await requireCampaignsOn(actor.tenantId);
  const campaign = await getCampaign(actor.tenantId, id);
  if (campaign.status !== "draft") throw new MessagingError("invalid_state", "Only a draft can be sent or scheduled.");
  const allowance = await usageRemaining(actor.tenantId, "messages");
  if (allowance.limit === 0) throw new MessagingError("plan_limit", "Your plan includes no monthly messages. Upgrade to send campaigns.");
  if (campaign.channel === "whatsapp") {
    if (!(await hasFeature(actor.tenantId, "whatsapp"))) throw new MessagingError("feature_unavailable", "Your plan does not include WhatsApp.");
    if (!(await campaignTemplate(actor.tenantId, campaign.templateName, campaign.templateLanguage))) {
      throw new MessagingError("template_unavailable", "The template is no longer an approved marketing template on your default number.");
    }
  }
  const recipients = await countSegment(actor.tenantId, campaign.channel, parseSegment(campaign.segment));
  if (recipients === 0) throw new MessagingError("no_recipients", "No recipients: nobody in this segment has opted in to offers on this channel.");

  const now = opts.now ?? new Date();
  const at = opts.at && opts.at.getTime() > now.getTime() ? opts.at : now;
  return withTenant(actor.tenantId, async (tx) => {
    const [row] = await tx.update(marketingCampaigns)
      .set({ status: "scheduled", scheduledFor: at })
      .where(and(eq(marketingCampaigns.id, id), eq(marketingCampaigns.status, "draft")))
      .returning();
    if (!row) throw new MessagingError("invalid_state", "Only a draft can be sent or scheduled.");
    await recordAuditEvent(
      { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint },
      {
        action: "marketing.campaign_scheduled", entityType: "marketing_campaign", entityId: id,
        summary: `Campaign "${row.name}" scheduled for ${at.toISOString()} (${recipients} recipients now)`,
        metadata: { scheduledFor: at.toISOString(), recipientsAtSchedule: recipients, sendNow: at === now }, actorType: "user",
      },
      tx,
    );
    return row;
  });
}

/** Stops a campaign: nothing not yet sent will be. Already-sent messages stay recorded. */
export async function cancelCampaign(actor: MessagingActor, id: string): Promise<MarketingCampaign> {
  authorize(actor.roleKeys, "marketing:manage");
  return withTenant(actor.tenantId, async (tx) => {
    const [row] = await tx.update(marketingCampaigns)
      .set({ status: "cancelled", completedAt: new Date() })
      .where(and(eq(marketingCampaigns.tenantId, actor.tenantId), eq(marketingCampaigns.id, id),
        inArray(marketingCampaigns.status, ["draft", "scheduled", "sending"])))
      .returning();
    if (!row) throw new MessagingError("invalid_state", "This campaign can no longer be cancelled.");
    await tx.update(marketingSends).set({ status: "skipped", skipReason: "cancelled" })
      .where(and(eq(marketingSends.campaignId, id), eq(marketingSends.status, "queued")));
    await recordAuditEvent(
      { tenantId: actor.tenantId, actorUserId: actor.userId, fingerprint: actor.fingerprint },
      {
        action: "marketing.campaign_cancelled", entityType: "marketing_campaign", entityId: id,
        summary: `Campaign "${row.name}" cancelled`, metadata: {}, actorType: "user",
      },
      tx,
    );
    return row;
  });
}
