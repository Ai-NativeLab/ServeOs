import { NextRequest, NextResponse } from "next/server";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { placeOrder, type PlaceOrderInput, type PlaceOrderLine } from "@/server/ordering/service";
import { webFingerprint } from "@/server/audit/fingerprint";
import { cookies } from "next/headers";
import { CUSTOMER_COOKIE } from "@/server/customers/require-customer";
import { validateCustomerSession } from "@/server/customers/service";
import { DomainError } from "@/shared/errors";
import { isUuid } from "@/lib/uuid";
import { paymentMethodEnum } from "@/server/ordering/schema";
import { getCheckoutFieldsForCountry } from "@/server/checkout-config";
import { CheckoutFieldError } from "@/server/checkout-config/errors";
import { validateCheckoutAnswers, checkoutFieldLabel, taxReceiptEmail } from "@/lib/checkout-fields";
import { captureMissedOrder, missedOrderOnPlaced, type CaptureMissedOrderInput } from "@/server/missed-orders";
import { CHECKOUT_COOKIE, verifyCheckoutToken } from "@/server/missed-orders/checkout-token";
import { OrderProtectionError, PhoneConfirmationRequiredError } from "@/server/risk/errors";

/** P4: an explicit allowlist, not a spread — a numeric field only, never a
 *  string that could smuggle something into a jsonb column. */
function parseDimensions(raw: unknown): PlaceOrderLine["dimensions"] {
  if (typeof raw !== "object" || raw === null) return undefined;
  const d = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const out = { lengthMm: num(d.lengthMm), widthMm: num(d.widthMm), thicknessMm: num(d.thicknessMm) };
  return out.lengthMm === undefined && out.widthMm === undefined && out.thicknessMm === undefined ? undefined : out;
}

export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: "Invalid JSON", code: "invalid_request" }, { status: 400 });
  }
  const slug = typeof body.slug === "string" ? body.slug : undefined;
  const locale: "en" | "ar" = body.locale === "ar" ? "ar" : "en";
  if (!slug) return NextResponse.json({ error: "slug is required", code: "invalid_request" }, { status: 400 });
  // Checked here, not in placeOrder: a malformed id would otherwise reach the
  // prescriptions.id uuid column and come back as a 500.
  if (body.prescriptionId !== undefined && body.prescriptionId !== null && !isUuid(body.prescriptionId)) {
    return NextResponse.json({ error: "Invalid prescriptionId", code: "invalid_request" }, { status: 400 });
  }

  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) return NextResponse.json({ error: "Not found", code: "not_found" }, { status: 404 });

  // The store's checkout fields (G4, #226), judged with the same rules the
  // form ran. Name, phone and notes travel in their own body fields; every
  // other answer in `checkoutFields`. A switched-off field's value is dropped.
  // Missed orders (G5, #228): a refused attempt with a valid phone is kept.
  // Awaited (a serverless function may stop once it answers) but never allowed
  // to change the answer: a failed capture is logged and forgotten.
  // The checkout session comes from the token the store's checkout page was
  // served with (review fix) — never from the body. No valid token, no capture.
  // The token is good only with the browser cookie it was issued to (G6
  // review fix): copied to another client, it carries no session there.
  const jar = await cookies();
  const checkoutSession = verifyCheckoutToken(tenant.id, body.checkoutToken, jar.get(CHECKOUT_COOKIE)?.value);
  const sessionId = checkoutSession?.sessionId ?? null;
  const customerSessionCookie = jar.get(CUSTOMER_COOKIE)?.value;
  const keepMissed = async (reason: CaptureMissedOrderInput["reason"], detail: string) => {
    if (!sessionId) return;
    try {
      const signedIn = customerSessionCookie ? await validateCustomerSession(tenant.id, customerSessionCookie) : null;
      await captureMissedOrder(tenant.id, {
        branchId: typeof body.branchId === "string" ? body.branchId : null,
        customerName: typeof body.customerName === "string" ? body.customerName : null,
        phone: typeof body.customerPhone === "string" ? body.customerPhone : "",
        cart: body.lines, formValues: body.missedFormValues, reason, reasonDetail: detail,
        source: { locale, path: "/checkout" }, sessionId,
        customerId: signedIn?.customer.id ?? null,
        whatsappConsent: body.whatsappConsent === true,
        ip: webFingerprint(req).ip,
      });
    } catch (e) {
      console.error("missed order capture failed", { tenantId: tenant.id, error: e });
    }
  };

  const fields = await getCheckoutFieldsForCountry(tenant.id, tenant.country);
  const rawAnswers = typeof body.checkoutFields === "object" && body.checkoutFields !== null && !Array.isArray(body.checkoutFields)
    ? (body.checkoutFields as Record<string, unknown>) : {};
  const checked = validateCheckoutAnswers(fields, {
    ...rawAnswers, name: body.customerName, phone: body.customerPhone, notes: body.notes,
  }, tenant.country);
  if (!checked.ok) {
    const field = fields.find((f) => f.key === checked.key)!;
    const err = new CheckoutFieldError(checked.key, checked.reason, { en: checkoutFieldLabel(field, "en"), ar: checkoutFieldLabel(field, "ar") });
    await keepMissed("validation_failed", err.code);
    return NextResponse.json({ error: err.messageFor(locale), code: err.code, field: checked.key }, { status: 422 });
  }

  // A signed-in customer attaches to the order — resolved from the session
  // cookie against THIS tenant, never from the request body.
  const customerToken = (await cookies()).get(CUSTOMER_COOKIE)?.value;
  const customerSession = customerToken ? await validateCustomerSession(tenant.id, customerToken) : null;

  // Build the order input from an explicit allowlist — never spread the raw
  // body. In particular `now` is server-controlled only (it drives the
  // opening-hours check) and must not be accepted from the client.
  const input: PlaceOrderInput = {
    branchId: String(body.branchId ?? ""),
    customerId: customerSession?.customer.id,
    // The id returned by the just-completed prescription upload (#187 review).
    prescriptionId: isUuid(body.prescriptionId) ? body.prescriptionId : undefined,
    fulfillmentType: body.fulfillmentType === "delivery" ? "delivery" : "pickup",
    customerName: String(body.customerName ?? ""),
    customerPhone: String(body.customerPhone ?? ""),
    // Optional, and shaped-checked (not coerced) exactly like `notes` beside
    // it: a non-string is absent rather than the literal "undefined" that
    // `String(...)` would produce. The address itself is validated in
    // `placeOrder`, with the other order-shape rules.
    // Spec §2: the store's own email field is the receipt address only when
    // the merchant designated it so; otherwise only the fixed receipt input.
    customerEmail: taxReceiptEmail(fields, checked.values, typeof body.customerEmail === "string" ? body.customerEmail : undefined).value,
    notes: checked.values.notes,
    checkoutAnswers: checked.answers,
    // Recorded on the order. Only a supported locale is passed on — the
    // English fallback above is for error messages, not a fact about the order.
    locale: body.locale === "ar" || body.locale === "en" ? body.locale : undefined,
    areaId: typeof body.areaId === "string" ? body.areaId : undefined,
    addressText: typeof body.addressText === "string" ? body.addressText : undefined,
    scheduledFor: typeof body.scheduledFor === "string" ? body.scheduledFor : undefined,
    // An allowlist against the order enum itself, so a method added there is
    // orderable here without a second list to forget (that is how `bank` came
    // to be configurable-but-not-orderable). Anything unknown is cash.
    paymentMethod: paymentMethodEnum.enumValues.find((m) => m === body.paymentMethod) ?? "cash",
    paymentReference: typeof body.paymentReference === "string" ? body.paymentReference : undefined,
    // The receipt is named by the id the upload endpoint returned — never by a
    // URL or path of the client's choosing.
    paymentProofId: isUuid(body.paymentProofId) ? body.paymentProofId : undefined,
    lines: Array.isArray(body.lines)
      ? (body.lines as unknown[]).map((l): PlaceOrderLine => {
          const line = (l ?? {}) as Record<string, unknown>;
          return {
            productId: String(line.productId ?? ""),
            variantId: typeof line.variantId === "string" ? line.variantId : undefined,
            quantity: Number(line.quantity),
            selectedOptionIds: Array.isArray(line.selectedOptionIds)
              ? (line.selectedOptionIds as unknown[]).map(String)
              : [],
            dimensions: parseDimensions(line.dimensions),
          };
        })
      : [],
    // Promotions (#225): the code the shopper applied, and the discount the
    // page showed — compared at placement, never trusted.
    couponCode: typeof body.couponCode === "string" && body.couponCode.trim() ? body.couponCode.slice(0, 64) : undefined,
    expectedPromotionDiscount: typeof body.expectedPromotionDiscount === "number" && Number.isFinite(body.expectedPromotionDiscount)
      ? body.expectedPromotionDiscount : undefined,
    expectedPromotionIds: Array.isArray(body.expectedPromotionIds)
      ? (body.expectedPromotionIds as unknown[]).filter((v): v is string => typeof v === "string").slice(0, 50)
      : undefined,
    // Storefront placement — the actor stays a `customer`; capture the request
    // fingerprint (IP/UA) for the audit trail.
    audit: { fingerprint: webFingerprint(req) },
    // Order protection (G6, #236): the session and its issue time come from
    // the signed token; the honeypot and the shopper's code from the body.
    storefront: {
      sessionId,
      tokenId: checkoutSession?.tokenId ?? null,
      // When the session's checkout page was served: the time floor.
      tokenIssuedAt: checkoutSession?.startedAt ?? null,
      // The hidden field travels as `trap` (review fix): its input has a name
      // no browser autofill fills.
      honeypot: typeof body.trap === "string" && body.trap ? body.trap.slice(0, 200) : null,
      phoneCode: typeof body.phoneCode === "string" && body.phoneCode.trim() ? body.phoneCode.trim().slice(0, 12) : null,
      resendPhoneCode: body.resendPhoneCode === true,
      ip: webFingerprint(req).ip,
    },
    // On the order's own transaction, in a savepoint (a failure there never
    // costs the order): the shopper's open missed orders for the day are
    // closed, and a cart link's record becomes converted.
    onPlaced: missedOrderOnPlaced(tenant.id, {
      phone: String(body.customerPhone ?? ""), timeZone: tenant.timezone ?? "Africa/Cairo", sessionId,
      restoreToken: typeof body.restoreToken === "string" ? body.restoreToken.slice(0, 128) : null,
    }),
  };

  try {
    const result = await placeOrder(tenant.id, input);
    return NextResponse.json(result, { status: 201 });
  } catch (e) {
    if (e instanceof DomainError) {
      // A refusal by the store's own protection rules is kept under its own
      // reason; a request for a phone code is not a refusal and is not kept.
      const reason = e instanceof OrderProtectionError ? e.missedReason : "refused";
      if (reason) await keepMissed(reason, e.code);
      const extra = e instanceof PhoneConfirmationRequiredError ? { sentTo: e.sentTo } : {};
      return NextResponse.json({ error: e.messageFor(locale), code: e.code, ...extra }, { status: 422 });
    }
    console.error("placeOrder failed", { tenantId: tenant.id, error: e });
    return NextResponse.json({ error: "Something went wrong", code: "server_error" }, { status: 500 });
  }
}
