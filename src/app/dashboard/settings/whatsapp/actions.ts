"use server";
import { revalidatePath } from "next/cache";
import { requireFulfillmentPermission } from "../fulfillment-permission";
import { requireTenantManagePermission } from "../profile-permission";
import { setWhatsappNumber } from "@/server/tenancy/settings";
import { actionAudit } from "@/server/audit/action-context";
import { connectAccount, refreshAccountTemplates } from "@/server/whatsapp/connect";
import { unlinkAccount, setDefaultAccount } from "@/server/whatsapp/linking";
import { domainErrorValue } from "../../action-errors";

export async function setWhatsappNumberAction(formData: FormData) {
  const ctx = await requireFulfillmentPermission();
  const raw = String(formData.get("whatsappNumber") || "").trim();
  await setWhatsappNumber(ctx.tenantId, raw === "" ? null : raw, await actionAudit(ctx));
  revalidatePath("/dashboard/settings/whatsapp");
}

/** A Meta asset id as the popup reports it: digits only. Anything else — a
 *  wrong type, punctuation, an oversized string — is dropped, not forwarded. */
function metaId(v: unknown): string | undefined {
  return typeof v === "string" && /^\d{1,32}$/.test(v) ? v : undefined;
}

/**
 * Completes Embedded Signup for the store. `code` is the one-time code Meta's
 * popup handed the browser; `selection` is what the popup said the merchant
 * picked. Neither is trusted as an identifier: the business account and phone
 * number are read back from Meta on the server, and the selection only chooses
 * AMONG what that signup covers.
 *
 * `tenant:manage` (owners): this binds the store to a Meta business account,
 * stores a credential for it and consumes a plan quota — the same class of
 * decision as pairing a POS device, and deliberately narrower than the
 * `fulfillment:manage` that edits the click-to-chat number on the same page.
 */
export async function connectWhatsappAction(
  code: string,
  selection?: { wabaId?: unknown; phoneNumberId?: unknown },
): Promise<void | { error: string }> {
  const ctx = await requireTenantManagePermission();
  try {
    await connectAccount(ctx.tenantId, String(code ?? ""), await actionAudit(ctx), undefined, {
      wabaId: metaId(selection?.wabaId), phoneNumberId: metaId(selection?.phoneNumberId),
    });
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/settings/whatsapp");
}

export async function disconnectWhatsappAction(accountId: string): Promise<void | { error: string }> {
  const ctx = await requireTenantManagePermission();
  try {
    await unlinkAccount(ctx.tenantId, accountId, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/settings/whatsapp");
}

/** Chooses the number proactive order updates leave from. Owners only, like
 *  connecting: it changes which number customers hear from. */
export async function setDefaultWhatsappAction(accountId: string): Promise<void | { error: string }> {
  const ctx = await requireTenantManagePermission();
  try {
    await setDefaultAccount(ctx.tenantId, accountId, await actionAudit(ctx));
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/settings/whatsapp");
}

/**
 * Re-reads a number's template review status from Meta. `fulfillment:manage`,
 * the page's own permission: it changes nothing about the store's setup, only
 * brings what the page already shows up to date.
 */
export async function refreshWhatsappTemplatesAction(accountId: string): Promise<void | { error: string }> {
  const ctx = await requireFulfillmentPermission();
  try {
    await refreshAccountTemplates(ctx.tenantId, accountId);
  } catch (e) {
    return domainErrorValue(e);
  }
  revalidatePath("/dashboard/settings/whatsapp");
}
