import { WhatsAppSendError, type ExchangeResult, type RemoteTemplate } from "./provider";
import { selectSignupNumber, type SignupAssets, type SignupNumber, type SignupSelection } from "./signup-selection";

export type { ExchangeResult };

/** The Graph API version every call here uses. The browser half of Embedded
 *  Signup initialises Meta's SDK with the same value. */
export const GRAPH_VERSION = "v21.0";
export const GRAPH = `https://graph.facebook.com/${GRAPH_VERSION}`;
/** No Graph call may hang: the status worker sends under a row lease. */
export const GRAPH_TIMEOUT_MS = 30_000;

function graphFetch(url: string, init: RequestInit = {}): Promise<Response> {
  return fetch(url, { ...init, signal: AbortSignal.timeout(GRAPH_TIMEOUT_MS) });
}

/** How many business accounts one signup is inspected for. A real signup
 *  covers one; the bound only stops a pathological token fanning out. */
const MAX_WABAS = 10;

async function phoneNumbersOf(wabaId: string, token: string): Promise<SignupNumber[]> {
  const res = await graphFetch(`${GRAPH}/${encodeURIComponent(wabaId)}/phone_numbers`, {
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!res.ok) throw new Error(`WhatsApp phone lookup failed: ${res.status}`);
  const json = (await res.json()) as { data?: { id: string; display_phone_number: string }[] };
  return (json.data ?? []).map((p) => ({ phoneNumberId: p.id, displayPhoneNumber: p.display_phone_number }));
}

/**
 * The first half of Embedded Signup's server side, as Meta documents it for
 * Tech Providers:
 *
 *   1. exchange the one-time code for the customer's business token,
 *   2. read back WHICH WhatsApp business accounts that token covers,
 *   3. read their phone numbers, and pick the one the merchant selected.
 *
 * It changes nothing on Meta's side; `subscribeApp` is the step that does.
 *
 * `selection` is what Meta's popup told the BROWSER the merchant picked. It is
 * used only to choose among the accounts and numbers the token covers
 * (`selectSignupNumber`) — the identifiers returned always come from the Graph
 * responses here. A client that could name its own phoneNumberId could squat or
 * misroute another tenant's number, and every RLS boundary downstream would
 * then be protecting the wrong tenant.
 *
 * Phone-number REGISTRATION is deliberately not performed: the signup is
 * launched in coexistence mode (design D2), where the number is already
 * registered through the merchant's WhatsApp Business app and Meta says to skip
 * it. A number onboarded outside coexistence would also need
 * `POST /<phone-number-id>/register`.
 *
 * Errors carry an HTTP status and nothing else — never the app secret, the
 * token, or Meta's response body.
 */
export async function exchangeCode(code: string, selection: SignupSelection = {}): Promise<ExchangeResult> {
  const appId = process.env.WHATSAPP_APP_ID;
  const appSecret = process.env.WHATSAPP_APP_SECRET;
  if (!appId || !appSecret) throw new Error("WhatsApp app credentials are not configured");

  const tokenRes = await graphFetch(
    `${GRAPH}/oauth/access_token?client_id=${encodeURIComponent(appId)}&client_secret=${encodeURIComponent(appSecret)}&code=${encodeURIComponent(code)}`,
  );
  if (!tokenRes.ok) throw new Error(`WhatsApp code exchange failed: ${tokenRes.status}`);
  const { access_token: token } = (await tokenRes.json()) as { access_token?: string };
  if (!token) throw new Error("WhatsApp code exchange returned no token");

  const wabaRes = await graphFetch(`${GRAPH}/debug_token?input_token=${encodeURIComponent(token)}`, {
    headers: { Authorization: `Bearer ${appId}|${appSecret}` },
  });
  if (!wabaRes.ok) throw new Error(`WhatsApp token inspect failed: ${wabaRes.status}`);
  const debug = (await wabaRes.json()) as {
    data?: { granular_scopes?: { scope: string; target_ids?: string[] }[] };
  };
  const covered = [...new Set(
    (debug.data?.granular_scopes ?? [])
      .filter((s) => s.scope === "whatsapp_business_management")
      .flatMap((s) => s.target_ids ?? []),
  )];
  if (covered.length === 0) throw new Error("WhatsApp token carries no WABA");

  // Only look inside the account the merchant selected when it is one the
  // token covers; an unknown one is left for selectSignupNumber to refuse.
  const toInspect = selection.wabaId && covered.includes(selection.wabaId)
    ? [selection.wabaId]
    : covered.slice(0, MAX_WABAS);
  const assets: SignupAssets = [];
  for (const wabaId of toInspect) assets.push({ wabaId, numbers: await phoneNumbersOf(wabaId, token) });

  // The token goes back to the linking service, which encrypts it and keeps
  // only a reference on the account row (see secrets.ts).
  return { ...selectSignupNumber(assets, selection), accessToken: token };
}

/**
 * Subscribes this app to a business account's webhooks. This is what makes
 * inbound messages arrive — without it a "connected" number is deaf, so the
 * linking service treats its failure as the link failing.
 */
export async function subscribeApp(wabaId: string, accessToken: string): Promise<void> {
  const res = await graphFetch(`${GRAPH}/${encodeURIComponent(wabaId)}/subscribed_apps`, {
    method: "POST",
    headers: { Authorization: `Bearer ${accessToken}` },
  });
  if (!res.ok) throw new Error(`WhatsApp webhook subscription failed: ${res.status}`);
}

/** Lists a business account's message templates with their review status. */
export async function listMessageTemplates(wabaId: string, accessToken: string): Promise<RemoteTemplate[]> {
  const res = await graphFetch(
    `${GRAPH}/${encodeURIComponent(wabaId)}/message_templates?fields=id,name,language,status,category,components&limit=200`,
    { headers: { Authorization: `Bearer ${accessToken}` } },
  );
  if (!res.ok) throw new WhatsAppSendError(res.status, "template list");
  type Row = { id?: string; name?: string; language?: string; status?: string; category?: string; components?: { type?: string; text?: string }[] };
  const json = (await res.json()) as { data?: Row[] };
  return (json.data ?? [])
    .filter((t) => typeof t.name === "string" && typeof t.language === "string" && typeof t.status === "string")
    .map((t) => {
      // #229: category (MARKETING / UTILITY / AUTHENTICATION) decides whether a
      // campaign may use it; the body text is shown in the campaign preview.
      const body = Array.isArray(t.components) ? t.components.find((c) => c?.type === "BODY")?.text : undefined;
      return {
        id: t.id ?? null, name: t.name!, language: t.language!, status: t.status!,
        ...(typeof t.category === "string" ? { category: t.category } : {}),
        ...(typeof body === "string" ? { bodyText: body } : {}),
      };
    });
}
