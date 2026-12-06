"use server";
import { revalidatePath } from "next/cache";
import { requireFulfillmentPermission } from "../fulfillment-permission";
import { requireTenantManagePermission } from "../profile-permission";
import { setWhatsappNumber } from "@/server/tenancy/settings";
import { actionAudit } from "@/server/audit/action-context";
import { connectAccount } from "@/server/whatsapp/connect";
import { unlinkAccount } from "@/server/whatsapp/linking";
import { domainErrorValue } from "../../action-errors";

export async function setWhatsappNumberAction(formData: FormData) {
  const ctx = await requireFulfillmentPermission();
  const raw = String(formData.get("whatsappNumber") || "").trim();
  await setWhatsappNumber(ctx.tenantId, raw === "" ? null : raw, await actionAudit(ctx));
  revalidatePath("/dashboard/settings/whatsapp");
}

/**
 * Completes Embedded Signup for the store: `code` is the one-time code Meta's
 * popup handed the browser, and it is the ONLY thing taken from the client —
 * which business account and phone number it stands for is read back from Meta
 * on the server.
 *
 * `tenant:manage` (owners): this binds the store to a Meta business account,
 * stores a credential for it and consumes a plan quota — the same class of
 * decision as pairing a POS device, and deliberately narrower than the
 * `fulfillment:manage` that edits the click-to-chat number on the same page.
 */
export async function connectWhatsappAction(code: string): Promise<void | { error: string }> {
  const ctx = await requireTenantManagePermission();
  try {
    await connectAccount(ctx.tenantId, String(code ?? ""), await actionAudit(ctx));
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
