import { NextRequest, NextResponse } from "next/server";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import {
  CHECKOUT_COOKIE, CHECKOUT_COOKIE_MAX_AGE_S, newCheckoutCookieValue, refreshCheckoutToken,
} from "@/server/missed-orders/checkout-token";
import { isSameSite } from "../_lib/storefront-request";

/**
 * The checkout page's silent token refresh (G6, #236 review fix). The checkout
 * token lives two hours and is bound to the browser's checkout cookie; while
 * the page stays open it calls this to keep its session (same session, same
 * start time, a new token id). An expired or foreign token, or `restart`,
 * starts a new session — exactly what reloading the page would do, and no
 * more. Same-site callers only.
 */
export async function POST(req: NextRequest) {
  if (!isSameSite(req.headers.get("origin"), req.headers.get("host"))) {
    return NextResponse.json({ code: "forbidden" }, { status: 403 });
  }
  let body: Record<string, unknown> = {};
  try {
    const parsed: unknown = await req.json();
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) body = parsed as Record<string, unknown>;
  } catch {
    // An empty body is a plain refresh request.
  }
  const slug = req.headers.get("x-surface") === "storefront" ? req.headers.get("x-tenant-slug") : (typeof body.slug === "string" ? body.slug : null);
  const tenant = slug ? await getTenantBySlug(slug) : null;
  if (!tenant || !isTenantServable(tenant)) return NextResponse.json({ code: "not_found" }, { status: 404 });

  const existing = req.cookies.get(CHECKOUT_COOKIE)?.value;
  const cookie = existing ?? newCheckoutCookieValue();
  const checkoutToken = refreshCheckoutToken(tenant.id, body.checkoutToken, cookie, new Date(), { restart: body.restart === true });
  const res = NextResponse.json({ checkoutToken }, { headers: { "cache-control": "no-store" } });
  if (!existing) {
    const https = req.nextUrl.protocol === "https:" || req.headers.get("x-forwarded-proto") === "https";
    res.cookies.set(CHECKOUT_COOKIE, cookie, { path: "/", maxAge: CHECKOUT_COOKIE_MAX_AGE_S, sameSite: "lax", secure: https, httpOnly: true });
  }
  return res;
}
