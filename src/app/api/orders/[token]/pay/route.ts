import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { PREVIEW_COOKIE, verifyPreviewToken } from "@/server/payments/gateway/preview";
import { getTenantBySlug } from "@/server/tenancy";
import { getOrderByToken } from "@/server/ordering/service";
import { webFingerprint } from "@/server/audit/fingerprint";
import { startOrderPayment } from "@/server/payments/gateway/checkout";
import { expireIfOverdue } from "@/server/payments/gateway/expiry";
import { GatewayPaymentStartError } from "@/server/payments/gateway/errors";
import { DomainError } from "@/shared/errors";

/**
 * "Pay now" on the order page (#49): a new payment attempt for the SAME order,
 * while it is unpaid and before its deadline. The status token is the
 * capability, exactly as for cancel. The amount is the order's stored total;
 * the request carries nothing but the token (and the store, from the host).
 */
export async function POST(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const url = new URL(req.url);
  const slug = req.headers.get("x-tenant-slug") ?? url.searchParams.get("slug");
  const locale = url.searchParams.get("locale") === "ar" ? "ar" : "en";
  if (!slug) return NextResponse.json({ error: "slug is required", code: "invalid_request" }, { status: 400 });
  const tenant = await getTenantBySlug(slug);
  if (!tenant) return NextResponse.json({ error: "Not found", code: "not_found" }, { status: 404 });
  const order = await getOrderByToken(tenant.id, token);
  if (!order) return NextResponse.json({ error: "Not found", code: "not_found" }, { status: 404 });

  try {
    await expireIfOverdue(tenant.id, order);
    const preview = verifyPreviewToken((await cookies()).get(PREVIEW_COOKIE)?.value, tenant.id);
    const { checkoutUrl } = await startOrderPayment(tenant.id, { orderId: order.id, fingerprint: webFingerprint(req), preview });
    return NextResponse.json({ checkoutUrl });
  } catch (e) {
    if (e instanceof DomainError) return NextResponse.json({ error: e.messageFor(locale), code: e.code }, { status: 422 });
    if (e instanceof GatewayPaymentStartError) return NextResponse.json({ error: "Payment could not be started", code: "payment_start_failed" }, { status: 502 });
    console.error("startOrderPayment failed", { tenantId: tenant.id, orderId: order.id, error: e instanceof Error ? e.name : "error" });
    return NextResponse.json({ error: "Something went wrong", code: "server_error" }, { status: 500 });
  }
}
