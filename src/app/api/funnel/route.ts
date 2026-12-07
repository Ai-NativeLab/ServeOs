import { randomUUID } from "node:crypto";
import { NextResponse, type NextRequest } from "next/server";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { parseBeaconBody, recordBeaconEvent } from "@/server/funnel/record";
import { addressAllowed } from "@/server/funnel/address-limit";
import { FUNNEL_SESSION_COOKIE, sessionCookieOptions } from "@/server/funnel/session";
import { BEACON_MAX_BYTES } from "@/lib/funnel/beacon";
import { VISITOR_COOKIE, parseVisitorId } from "@/lib/tracking/visitor";
import { requestOrigin } from "@/lib/seo/urls";

/**
 * The storefront's first-party funnel beacon (G14, spec A4, A5). Always 204:
 * a refused beacon (wrong site, oversized, no visitor id, rate-limited,
 * unknown product) stores nothing and says nothing about why.
 */
export const dynamic = "force-dynamic";

const done = () => new NextResponse(null, { status: 204 });

export async function POST(req: NextRequest) {
  const slug = req.headers.get("x-tenant-slug");
  if (req.headers.get("x-surface") !== "storefront" || !slug) return done();

  // Same-site only: the browser's Origin must be this store's own origin.
  const origin = requestOrigin(req.headers.get("host"), req.headers.get("x-forwarded-proto"));
  if (!origin || req.headers.get("origin") !== origin) return done();

  const address = (req.headers.get("x-forwarded-for") ?? "").split(",")[0]?.trim() || req.headers.get("x-real-ip") || null;
  if (!addressAllowed(address)) return done();

  const declared = Number(req.headers.get("content-length") ?? "0");
  if (declared > BEACON_MAX_BYTES) return done();
  let raw: string;
  try {
    raw = await req.text();
  } catch {
    // The page went away mid-request (a beacon sent on navigation): nothing to record.
    return done();
  }
  if (raw.length > BEACON_MAX_BYTES) return done();
  const input = parseBeaconBody(raw);
  if (!input) return done();

  const visitorId = parseVisitorId(req.cookies.get(VISITOR_COOKIE)?.value);
  if (!visitorId) return done();

  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) return done();

  const existing = parseVisitorId(req.cookies.get(FUNNEL_SESSION_COOKIE)?.value);
  const sessionId = existing ?? randomUUID();
  await recordBeaconEvent(tenant.id, { visitorId, sessionId, newSession: existing === null }, input);

  const res = done();
  // Refreshed by every beacon: 30 minutes of inactivity ends the session.
  res.cookies.set(FUNNEL_SESSION_COOKIE, sessionId, sessionCookieOptions(origin.startsWith("https:")));
  return res;
}
