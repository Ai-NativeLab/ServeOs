import { NextRequest, NextResponse } from "next/server";
import { getTenantBySlug } from "@/server/tenancy";
import { getOrderByToken } from "@/server/ordering/service";
import { expireIfOverdue } from "@/server/payments/gateway/expiry";
import { paymentInFlight } from "@/server/payments/gateway/checkout";
import { onlinePaymentState } from "@/app/order/[token]/online-payment-state";

export async function GET(req: NextRequest, { params }: { params: Promise<{ token: string }> }) {
  const { token } = await params;
  const slug = req.headers.get("x-tenant-slug") ?? new URL(req.url).searchParams.get("slug");
  if (!slug) return NextResponse.json({ error: "slug is required" }, { status: 400 });

  const tenant = await getTenantBySlug(slug);
  if (!tenant) return NextResponse.json({ error: "Not found" }, { status: 404 });

  let order = await getOrderByToken(tenant.id, token);
  if (!order) return NextResponse.json({ error: "Not found" }, { status: 404 });
  // #49: an online order whose payment time ran out is expired on read, so the
  // shopper never sees "waiting for payment" past the deadline.
  if (await expireIfOverdue(tenant.id, order)) order = (await getOrderByToken(tenant.id, token)) ?? order;
  return NextResponse.json({
    status: order.status, paymentStatus: order.paymentStatus, fulfillmentType: order.fulfillmentType,
    // #49: null for every non-online order, so the existing shape is unchanged for them.
    onlinePayment: onlinePaymentState(order),
    ...(onlinePaymentState(order) === "awaiting" ? { paymentInFlight: await paymentInFlight(tenant.id, order.id) } : {}),
  });
}
