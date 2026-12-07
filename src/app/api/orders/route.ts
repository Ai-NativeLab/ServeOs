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
import { startOrderPayment, isPayerEmail, PayerEmailRequiredError } from "@/server/payments/gateway/checkout";
import { GatewayPaymentStartError } from "@/server/payments/gateway/errors";
import { PREVIEW_COOKIE, verifyPreviewToken } from "@/server/payments/gateway/preview";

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

  // A signed-in customer attaches to the order — resolved from the session
  // cookie against THIS tenant, never from the request body.
  const jar = await cookies();
  const customerToken = jar.get(CUSTOMER_COOKIE)?.value;
  // #49 review: the owner's test-mode preview, proven by a token verified for
  // THIS store — never by a body field.
  const gatewayPreview = verifyPreviewToken(jar.get(PREVIEW_COOKIE)?.value, tenant.id);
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
    customerEmail: typeof body.customerEmail === "string" ? body.customerEmail : undefined,
    notes: typeof body.notes === "string" ? body.notes : undefined,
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
    // Storefront placement — the actor stays a `customer`; capture the request
    // fingerprint (IP/UA) for the audit trail.
    audit: { fingerprint: webFingerprint(req) },
    gatewayPreview,
  };

  // #49: paying online needs an email for Paymob. Checked BEFORE the order
  // exists, so a typo never leaves an unpayable order holding stock.
  const payingOnline = input.paymentMethod === "card" || input.paymentMethod === "wallet";
  const payerEmail = payingOnline && typeof body.payerEmail === "string" ? body.payerEmail.trim() : undefined;
  if (payingOnline && !isPayerEmail(payerEmail)) {
    const e = new PayerEmailRequiredError();
    return NextResponse.json({ error: e.messageFor(locale), code: e.code }, { status: 422 });
  }

  try {
    const result = await placeOrder(tenant.id, input);
    if (!payingOnline) return NextResponse.json(result, { status: 201 });
    // The order is committed (unpaid, stock held, with a deadline). Starting the
    // payment can still fail — the shopper then lands on the order page, which
    // offers "Pay now" until the deadline. Either way the answer is 201.
    try {
      const { checkoutUrl } = await startOrderPayment(tenant.id, { orderId: result.orderId, payerEmail, fingerprint: webFingerprint(req), preview: gatewayPreview });
      return NextResponse.json({ ...result, payment: { checkoutUrl } }, { status: 201 });
    } catch (pe) {
      if (pe instanceof GatewayPaymentStartError || pe instanceof DomainError) {
        console.error("online payment start failed", { tenantId: tenant.id, orderId: result.orderId, outcome: pe instanceof GatewayPaymentStartError ? pe.outcome : pe.code });
        return NextResponse.json({ ...result, payment: { error: "payment_start_failed" } }, { status: 201 });
      }
      throw pe;
    }
  } catch (e) {
    if (e instanceof DomainError) {
      return NextResponse.json({ error: e.messageFor(locale), code: e.code }, { status: 422 });
    }
    console.error("placeOrder failed", { tenantId: tenant.id, error: e });
    return NextResponse.json({ error: "Something went wrong", code: "server_error" }, { status: 500 });
  }
}
