import type { ExchangeResult } from "./provider";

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

/**
 * The server half of Embedded Signup, as Meta documents it for Tech Providers:
 *
 *   1. exchange the one-time code for the customer's business token,
 *   2. read back WHICH WhatsApp business account that token covers,
 *   3. read that account's phone number,
 *   4. subscribe this app to the account's webhooks.
 *
 * Step 4 is what makes inbound messages arrive; without it a "connected"
 * number is deaf, so its failure fails the whole link.
 *
 * The identifiers MUST come from here and never from the browser callback:
 * a client that could name its own phoneNumberId could squat or misroute
 * another tenant's number, and every RLS boundary downstream would then be
 * protecting the wrong tenant.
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
export async function exchangeCode(code: string): Promise<ExchangeResult> {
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
  const wabaId = debug.data?.granular_scopes
    ?.find((s) => s.scope === "whatsapp_business_management")?.target_ids?.[0];
  if (!wabaId) throw new Error("WhatsApp token carries no WABA");

  const phoneRes = await graphFetch(`${GRAPH}/${wabaId}/phone_numbers`, { headers: { Authorization: `Bearer ${token}` } });
  if (!phoneRes.ok) throw new Error(`WhatsApp phone lookup failed: ${phoneRes.status}`);
  const phones = (await phoneRes.json()) as { data?: { id: string; display_phone_number: string }[] };
  const phone = phones.data?.[0];
  if (!phone) throw new Error("WABA has no phone number");

  const subRes = await graphFetch(`${GRAPH}/${wabaId}/subscribed_apps`, {
    method: "POST",
    headers: { Authorization: `Bearer ${token}` },
  });
  if (!subRes.ok) throw new Error(`WhatsApp webhook subscription failed: ${subRes.status}`);

  // The token goes back to the linking service, which encrypts it and keeps
  // only a reference on the account row (see secrets.ts).
  return { wabaId, phoneNumberId: phone.id, displayPhoneNumber: phone.display_phone_number, accessToken: token };
}
