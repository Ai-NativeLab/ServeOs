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

/** P4: an explicit allowlist, not a spread — a numeric field only, never a
 *  string that could smuggle something into a jsonb column. */
function parseDimensions(raw: unknown): PlaceOrderLine["dimensions"] {
  if (typeof raw !== "object" || raw === null) return undefined;
  const d = raw as Record<string, unknown>;
  const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
  const out = { lengthMm: num(d.lengthMm), widthMm: num(d.widthMm), thicknessMm: num(d.thicknessMm) };
  return out.lengthMm === undefined && out.widthMm === undefined && out.thicknessMm === undefined ? undefined : out;
}

/** S1: the shipping address, field by field — strings only, nothing else copied. */
function parseShippingAddress(raw: unknown): PlaceOrderInput["shippingAddress"] {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return undefined;
  const a = raw as Record<string, unknown>;
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  const out: NonNullable<PlaceOrderInput["shippingAddress"]> = {
    governorate: str(a.governorate) ?? "", city: str(a.city) ?? "", street: str(a.street) ?? "",
  };
  if (str(a.building) !== undefined) out.building = str(a.building);
  if (str(a.landmark) !== undefined) out.landmark = str(a.landmark);
  return out;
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
    fulfillmentType: body.fulfillmentType === "delivery" || body.fulfillmentType === "shipping" ? body.fulfillmentType : "pickup",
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
    // S1 shipping. A malformed zone id never reaches the uuid column.
    shippingZoneId: isUuid(body.shippingZoneId) ? body.shippingZoneId : undefined,
    shippingAddress: parseShippingAddress(body.shippingAddress),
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
  };

  try {
    const result = await placeOrder(tenant.id, input);
    return NextResponse.json(result, { status: 201 });
  } catch (e) {
    if (e instanceof DomainError) {
      return NextResponse.json({ error: e.messageFor(locale), code: e.code }, { status: 422 });
    }
    console.error("placeOrder failed", { tenantId: tenant.id, error: e });
    return NextResponse.json({ error: "Something went wrong", code: "server_error" }, { status: 500 });
  }
}
