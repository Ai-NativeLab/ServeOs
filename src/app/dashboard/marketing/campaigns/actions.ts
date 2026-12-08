"use server";
import { revalidatePath } from "next/cache";
import { redirect } from "next/navigation";
import { requireMarketingPermission } from "../../marketing-permission";
import { actionAudit } from "@/server/audit/action-context";
import { createCampaign, scheduleCampaign, cancelCampaign, type MessagingActor } from "@/server/messaging";

async function actor(): Promise<MessagingActor> {
  const ctx = await requireMarketingPermission();
  const audit = await actionAudit(ctx);
  return { tenantId: ctx.tenantId, userId: ctx.user.id, roleKeys: ctx.roleKeys, fingerprint: audit.fingerprint };
}
const msg = (e: unknown) => encodeURIComponent(e instanceof Error ? e.message : "Something went wrong");

/** Saves a draft and opens its preview. */
export async function createCampaignAction(formData: FormData): Promise<void> {
  const a = await actor();
  const channel = formData.get("channel") === "whatsapp" ? "whatsapp" : "email";
  const kind = String(formData.get("segmentKind") ?? "all");
  const segment = kind === "lapsed" ? { kind, days: Number(formData.get("days") ?? 60) }
    : kind === "product" ? { kind, productId: String(formData.get("productId") ?? "") }
    : kind === "category" ? { kind, categoryId: String(formData.get("categoryId") ?? "") }
    : { kind };
  const [templateName, templateLanguage] = String(formData.get("template") ?? "|").split("|");
  const templateParams = String(formData.get("templateParams") ?? "").split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
  let id: string;
  try {
    const c = await createCampaign(a, {
      name: String(formData.get("name") ?? ""), channel, segment,
      emailSubject: String(formData.get("emailSubject") ?? ""), emailBody: String(formData.get("emailBody") ?? ""),
      templateName, templateLanguage, templateParams,
    });
    id = c.id;
  } catch (e) {
    redirect(`/dashboard/marketing/campaigns/new?error=${msg(e)}`);
  }
  revalidatePath("/dashboard/marketing");
  redirect(`/dashboard/marketing/campaigns/${id}`);
}

/** Send now (no time given) or schedule. The time is the store's local time. */
export async function scheduleCampaignAction(formData: FormData): Promise<void> {
  const a = await actor();
  const id = String(formData.get("id") ?? "");
  const when = String(formData.get("at") ?? "");
  const offsetMin = Number(formData.get("tzOffsetMinutes") ?? 0);
  // datetime-local carries no zone; the page sends the store's UTC offset.
  const at = when ? new Date(Date.parse(`${when}:00Z`) - offsetMin * 60_000) : undefined;
  try {
    await scheduleCampaign(a, id, { at });
  } catch (e) {
    redirect(`/dashboard/marketing/campaigns/${id}?error=${msg(e)}`);
  }
  revalidatePath(`/dashboard/marketing/campaigns/${id}`);
  redirect(`/dashboard/marketing/campaigns/${id}`);
}

export async function cancelCampaignAction(formData: FormData): Promise<void> {
  const a = await actor();
  const id = String(formData.get("id") ?? "");
  try {
    await cancelCampaign(a, id);
  } catch (e) {
    redirect(`/dashboard/marketing/campaigns/${id}?error=${msg(e)}`);
  }
  revalidatePath(`/dashboard/marketing/campaigns/${id}`);
  redirect(`/dashboard/marketing/campaigns/${id}`);
}
