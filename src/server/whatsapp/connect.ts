import { desc, eq } from "drizzle-orm";
import { withTenant } from "@/db/with-tenant";
import type { AuditActorInput } from "@/server/audit/service";
import { checkQuota, hasFeature, QuotaExceededError } from "@/server/entitlements";
import { DomainError } from "@/shared/errors";
import { whatsappAccounts, type WhatsappAccount } from "./schema";
import { GRAPH_VERSION } from "./graph";
import { tokenEncryptionConfigured } from "./secrets";
import { listStatusTemplates } from "./templates";
import { defaultAccountOf } from "./sender";
import { linkAccount } from "./linking";
import { WhatsappNotConfiguredError, WhatsappSignupFailedError } from "./errors";
import type { WhatsAppProvider } from "./provider";
import type { SignupSelection } from "./signup-selection";

export { WhatsappNotConfiguredError } from "./errors";

/**
 * What the deployment must have before a merchant can connect a number:
 *
 *   WHATSAPP_APP_ID                     the Meta app (public — sent to the browser)
 *   WHATSAPP_APP_SECRET                 its secret (server only; also verifies webhooks)
 *   WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID  the app's Embedded Signup configuration (public)
 *   WHATSAPP_TOKEN_ENCRYPTION_KEY       32 random bytes, base64 or hex — encrypts
 *                                       each merchant's token at rest
 *
 * With any of them absent the settings page says connection is not available
 * yet. `missing` names them for operators and logs; it is never shown to a
 * merchant.
 */
export type WhatsappConnectConfig =
  | { available: true; appId: string; configId: string; graphVersion: string }
  | { available: false; missing: string[] };

export function whatsappConnectConfig(): WhatsappConnectConfig {
  const appId = process.env.WHATSAPP_APP_ID?.trim();
  const configId = process.env.WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID?.trim();
  const missing = [
    appId ? null : "WHATSAPP_APP_ID",
    process.env.WHATSAPP_APP_SECRET?.trim() ? null : "WHATSAPP_APP_SECRET",
    configId ? null : "WHATSAPP_EMBEDDED_SIGNUP_CONFIG_ID",
    tokenEncryptionConfigured() ? null : "WHATSAPP_TOKEN_ENCRYPTION_KEY",
  ].filter((v): v is string => v !== null);

  if (missing.length > 0 || !appId || !configId) return { available: false, missing };
  return { available: true, appId, configId, graphVersion: GRAPH_VERSION };
}

export type ConnectedNumber = Pick<WhatsappAccount, "id" | "displayPhoneNumber" | "status" | "linkedAt" | "disconnectedAt"> & {
  /** Its stored token can no longer be used: shown as "needs reconnecting",
   *  never as "connected". */
  needsReconnect: boolean;
  /** The number proactive (template) messages leave from. */
  isDefault: boolean;
  /** Order-update template state, for an active number only. */
  templates: Awaited<ReturnType<typeof listStatusTemplates>>;
};

export type WhatsappConnectState = {
  /** The plan includes the WhatsApp feature. */
  entitled: boolean;
  config: WhatsappConnectConfig;
  /** Every number this store has connected, active first, newest first. */
  accounts: ConnectedNumber[];
  activeCount: number;
  /** The plan's number quota — known only once it has been reached. */
  numbersLimit: number | null;
  canConnect: boolean;
  /** Why connecting is blocked, most fundamental reason first. */
  blockedBy: null | "plan" | "not_configured" | "quota";
};

/** Everything the dashboard's WhatsApp settings page renders. Read-only. */
export async function getWhatsappConnectState(tenantId: string): Promise<WhatsappConnectState> {
  const config = whatsappConnectConfig();
  const entitled = await hasFeature(tenantId, "whatsapp");

  // whatsapp_accounts is control-plane (no RLS): the tenant filter is explicit.
  const rows = await withTenant(tenantId, (tx) => tx.select().from(whatsappAccounts)
    .where(eq(whatsappAccounts.tenantId, tenantId))
    .orderBy(desc(whatsappAccounts.linkedAt)));
  const ordered = [...rows.filter((r) => r.status === "active"), ...rows.filter((r) => r.status !== "active")];

  const defaultId = defaultAccountOf(
    rows.filter((r) => r.status === "active").sort((a, b) => a.linkedAt.getTime() - b.linkedAt.getTime()),
  )?.id;
  const accounts: ConnectedNumber[] = [];
  for (const r of ordered) {
    accounts.push({
      id: r.id, displayPhoneNumber: r.displayPhoneNumber, status: r.status,
      linkedAt: r.linkedAt, disconnectedAt: r.disconnectedAt,
      needsReconnect: r.status === "active" && r.needsReconnectAt !== null,
      isDefault: r.id === defaultId,
      templates: r.status === "active" ? await listStatusTemplates(tenantId, r.id) : [],
    });
  }
  const activeCount = rows.filter((r) => r.status === "active").length;

  let numbersLimit: number | null = null;
  let quotaLeft = true;
  if (entitled) {
    try {
      await checkQuota(tenantId, "whatsapp_numbers", activeCount);
    } catch (e) {
      if (!(e instanceof QuotaExceededError)) throw e;
      quotaLeft = false;
      numbersLimit = e.limit;
    }
  }

  const blockedBy = !entitled ? "plan" : !config.available ? "not_configured" : !quotaLeft ? "quota" : null;
  return { entitled, config, accounts, activeCount, numbersLimit, canConnect: blockedBy === null, blockedBy };
}

/**
 * The dashboard's connect step: refuses up front when the deployment is not
 * configured (so no signup code is spent on a link that cannot be stored), then
 * links. A provider failure — an expired code, Meta refusing a follow-up call —
 * becomes one safe, generic error; the detail is logged for operators.
 */
export async function connectAccount(
  tenantId: string,
  code: string,
  audit: AuditActorInput,
  provider?: Pick<WhatsAppProvider, "exchangeCode" | "subscribeApp" | "listTemplates">,
  selection?: SignupSelection,
): Promise<WhatsappAccount> {
  if (!whatsappConnectConfig().available) throw new WhatsappNotConfiguredError();
  if (!code.trim()) throw new WhatsappSignupFailedError();
  try {
    return await linkAccount(tenantId, { code, selection }, audit, provider);
  } catch (e) {
    if (e instanceof DomainError) throw e;
    console.error("whatsapp: connect failed", e instanceof Error ? e.message : e);
    throw new WhatsappSignupFailedError();
  }
}
