import { NextRequest, NextResponse } from "next/server";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { captureMissedOrder } from "@/server/missed-orders";
import { CHECKOUT_COOKIE, verifyCheckoutToken } from "@/server/missed-orders/checkout-token";
import { webFingerprint } from "@/server/audit/fingerprint";
import { CUSTOMER_COOKIE } from "@/server/customers/require-customer";
import { validateCustomerSession } from "@/server/customers/service";
import { isSameSite, readCapped } from "../_lib/storefront-request";

/** A snapshot is a cart of ids and a few form values; anything bigger is not one. */
const MAX_BODY_BYTES = 16 * 1024;

/**
 * The checkout's own captures (G5, #228): a submit the form refused, and the
 * debounced / page-leave snapshot once the phone is valid. Always answers
 * 204 — a shopper's page never learns whether, or why, nothing was kept.
 * Server-side refusals are captured by `/api/orders` itself.
 *
 * Open to an anonymous visitor, so (review fixes), like the receipt upload:
 *  - the store comes from the host the proxy classified, never the body;
 *  - it requires a same-site `Origin`;
 *  - the body is read through a 16 KB cap;
 *  - it requires the checkout token the store's own checkout page was served
 *    with, presented with the browser cookie it was issued to: the token names
 *    the store and the checkout session, so a capture can only ever write
 *    that session's own record;
 *  - the cart is rebuilt from the catalogue and the limits are applied in
 *    `captureMissedOrder`.
 */
export async function POST(req: NextRequest) {
  const done = () => new NextResponse(null, { status: 204 });
  const slug = req.headers.get("x-tenant-slug");
  if (req.headers.get("x-surface") !== "storefront" || !slug) return done();
  if (!isSameSite(req.headers.get("origin"), req.headers.get("host"))) return done();
  if (Number(req.headers.get("content-length") ?? 0) > MAX_BODY_BYTES) return done();
  const raw = await readCapped(req.body, MAX_BODY_BYTES);
  if (!raw) return done();
  let body: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(new TextDecoder().decode(raw));
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return done();
    body = parsed as Record<string, unknown>;
  } catch {
    return done();
  }
  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) return done();
  // Bound to the browser's own checkout cookie (G6 review fix).
  const session = verifyCheckoutToken(tenant.id, body.checkoutToken, req.cookies.get(CHECKOUT_COOKIE)?.value);
  if (!session) return done();
  try {
    // A signed-in shopper is attached from their own session cookie, never the body.
    const customerToken = req.cookies.get(CUSTOMER_COOKIE)?.value;
    const customer = customerToken ? await validateCustomerSession(tenant.id, customerToken) : null;
    await captureMissedOrder(tenant.id, {
      branchId: typeof body.branchId === "string" ? body.branchId : null,
      customerName: typeof body.customerName === "string" ? body.customerName : null,
      phone: typeof body.customerPhone === "string" ? body.customerPhone : "",
      cart: body.lines,
      formValues: body.formValues,
      // Only the two reasons a page can report; a server refusal is the order route's to record.
      reason: body.reason === "validation_failed" ? "validation_failed" : "abandoned",
      reasonDetail: typeof body.reasonDetail === "string" ? body.reasonDetail : null,
      source: body.source,
      sessionId: session.sessionId,
      customerId: customer?.customer.id ?? null,
      whatsappConsent: body.whatsappConsent === true,
      ip: webFingerprint(req).ip,
    });
  } catch (e) {
    console.error("missed order capture failed", { tenantId: tenant.id, error: e });
  }
  return done();
}
