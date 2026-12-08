"use server";
import { revalidatePath } from "next/cache";
import { requireIntegrationsPermission } from "../../integrations-permission";
import { createApiKey, revokeApiKey, rotateApiKey } from "@/server/public-api/keys";
import { isApiScope } from "@/server/public-api/scopes";
import { actionAudit } from "@/server/audit/action-context";
import { DomainError } from "@/shared/errors";

export type OneTimeSecret = { secret: string; prefix: string; name: string } | { error: string } | undefined;

const PATH = "/dashboard/settings/api-keys";

export async function createApiKeyAction(formData: FormData): Promise<OneTimeSecret> {
  const ctx = await requireIntegrationsPermission();
  const scopes = formData.getAll("scopes").map(String).filter(isApiScope);
  try {
    const { key, secret } = await createApiKey(ctx.tenantId, { name: String(formData.get("name") ?? ""), scopes }, await actionAudit(ctx));
    revalidatePath(PATH);
    return { secret, prefix: key.prefix, name: key.name };
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
}

export async function rotateApiKeyAction(keyId: string): Promise<OneTimeSecret> {
  const ctx = await requireIntegrationsPermission();
  try {
    const { key, secret } = await rotateApiKey(ctx.tenantId, keyId, await actionAudit(ctx));
    revalidatePath(PATH);
    return { secret, prefix: key.prefix, name: key.name };
  } catch (e) {
    if (e instanceof DomainError) return { error: e.messageFor("en") };
    throw e;
  }
}

export async function revokeApiKeyAction(keyId: string): Promise<void> {
  const ctx = await requireIntegrationsPermission();
  await revokeApiKey(ctx.tenantId, keyId, await actionAudit(ctx));
  revalidatePath(PATH);
}
