import { NextRequest, NextResponse } from "next/server";
import { getTenantBySlug } from "@/server/tenancy";
import { PREVIEW_COOKIE, PREVIEW_TTL_MS, verifyPreviewToken } from "@/server/payments/gateway/preview";

/**
 * The storefront end of the owner's test-mode preview (#49 review). Reached
 * from Settings → Online payments with a token minted for THIS store; sets it
 * as a host-only cookie and sends the owner to the store's menu. Checkout,
 * the order route and "Pay now" read the cookie and re-verify it for the store
 * every time. Anything that does not verify is a 404 — nothing to probe.
 */
export async function GET(req: NextRequest) {
  const slug = req.headers.get("x-tenant-slug") ?? req.nextUrl.searchParams.get("slug");
  const token = req.nextUrl.searchParams.get("token");
  const tenant = slug ? await getTenantBySlug(slug) : null;
  if (!tenant || !verifyPreviewToken(token, tenant.id)) return new NextResponse(null, { status: 404 });
  const res = NextResponse.redirect(new URL("/", req.url), 303);
  res.cookies.set(PREVIEW_COOKIE, token as string, {
    httpOnly: true, sameSite: "lax", secure: req.nextUrl.protocol === "https:", path: "/", maxAge: Math.floor(PREVIEW_TTL_MS / 1000),
  });
  return res;
}
