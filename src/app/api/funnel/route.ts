import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { parseBeaconBody, recordBeaconEvent } from "@/server/funnel/record";
import { takeFunnelBudget, ADDRESS_EVENTS_PER_MINUTE } from "@/server/funnel/budget";
import { dayHash, verifyPageToken } from "@/server/funnel/keys";
import { FUNNEL_SESSION_COOKIE, sessionCookieOptions } from "@/server/funnel/session";
import { BEACON_MAX_BYTES } from "@/lib/funnel/beacon";
import { VISITOR_COOKIE, parseVisitorId } from "@/lib/tracking/visitor";
import { CONSENT_COOKIE, parseConsent } from "@/lib/tracking/consent";
import { requestOrigin } from "@/lib/seo/urls";

/**
 * The storefront's first-party funnel beacon (G14, spec A4, A5). Always 204:
 * a refused beacon (wrong site, declined consent, rate-limited address,
 * oversized or malformed body, no visitor id, no valid page token, unknown
 * product) stores nothing and says nothing about why — nor does a failed
 * database write, which is logged instead.
 *
 * A visit is recorded only with the short-lived token the server-rendered
 * page issued for THIS store and THIS visitor cookie (`server/funnel/keys`),
 * so a script cannot record visits from fresh random visitor ids without
 * fetching a page for each; per-address and per-visitor limits are counted in
 * Postgres, so they hold across server instances.
 */
export const dynamic = "force-dynamic";

const done = () => new NextResponse(null, { status: 204 });

/** The body, read no further than `max` bytes; null when larger or cut off. */
async function readCapped(req: NextRequest, max: number): Promise<string | null> {
  const declared = req.headers.get("content-length");
  if (declared !== null && Number(declared) > max) return null;
  if (!req.body) return "";
  const reader = req.body.getReader();
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) break;
      size += value.byteLength;
      if (size > max) {
        await reader.cancel().catch(() => {});
        return null;
      }
      parts.push(value);
    }
  } catch {
    // The page went away mid-request (a beacon sent on navigation).
    return null;
  }
  return new TextDecoder().decode(Buffer.concat(parts));
}

function clientAddress(req: NextRequest): string | null {
  return (req.headers.get("x-forwarded-for") ?? "").split(",")[0]?.trim() || req.headers.get("x-real-ip") || null;
}

export async function POST(req: NextRequest) {
  const slug = req.headers.get("x-tenant-slug");
  if (req.headers.get("x-surface") !== "storefront" || !slug) return done();

  // Same-site only: the browser's Origin must be this store's own origin.
  const origin = requestOrigin(req.headers.get("host"), req.headers.get("x-forwarded-proto"));
  if (!origin || req.headers.get("origin") !== origin) return done();
  // An explicit decline stops funnel recording for this browser (spec A3).
  if (parseConsent(req.cookies.get(CONSENT_COOKIE)?.value) === "denied") return done();

  try {
    const tenant = await getTenantBySlug(slug);
    if (!tenant || !isTenantServable(tenant)) return done();

    // Per client address, before the body is even read; the key is a
    // per-day salted hash, never the address.
    const address = clientAddress(req);
    if (address && !(await takeFunnelBudget(`a:${tenant.id}:${await dayHash("address", address, new Date())}`, ADDRESS_EVENTS_PER_MINUTE))) {
      return done();
    }

    const raw = await readCapped(req, BEACON_MAX_BYTES);
    if (raw === null) return done();
    const input = parseBeaconBody(raw);
    if (!input) return done();

    const visitorId = parseVisitorId(req.cookies.get(VISITOR_COOKIE)?.value);
    if (!visitorId) return done();
    // A page this store's server rendered for THIS visitor, recently.
    if (!(await verifyPageToken(input.token, tenant.id, visitorId))) return done();

    // The session the server-rendered page issued; only a visit starts a new one.
    const existing = parseVisitorId(req.cookies.get(FUNNEL_SESSION_COOKIE)?.value);
    const sessionId = existing ?? (input.event === "visit" ? randomUUID() : null);
    await recordBeaconEvent(tenant.id, { visitorId, sessionId }, input);

    const res = done();
    // Refreshed by every beacon: 30 minutes of inactivity ends the session.
    if (sessionId) res.cookies.set(FUNNEL_SESSION_COOKIE, sessionId, sessionCookieOptions(origin.startsWith("https:")));
    return res;
  } catch (error) {
    console.error("funnel beacon not recorded", { error: error instanceof Error ? error.name : "unknown" });
    return done();
  }
}
