import { NextRequest, NextResponse } from "next/server";
import { getTenantBySlug, isTenantServable } from "@/server/tenancy";
import { captureMissedOrder } from "@/server/missed-orders";
import { webFingerprint } from "@/server/audit/fingerprint";

/**
 * The checkout's own captures (G5, #228): a submit the form refused, and the
 * debounced / page-leave snapshot once the phone is valid. Always answers
 * 204 — a shopper's page never learns whether, or why, nothing was kept.
 * Server-side refusals are captured by `/api/orders` itself.
 */
export async function POST(req: NextRequest) {
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(await req.text());
  } catch {
    return new NextResponse(null, { status: 204 });
  }
  const slug = req.headers.get("x-tenant-slug") ?? (typeof body.slug === "string" ? body.slug : null);
  if (!slug) return new NextResponse(null, { status: 204 });
  const tenant = await getTenantBySlug(slug);
  if (!tenant || !isTenantServable(tenant)) return new NextResponse(null, { status: 204 });
  try {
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
      whatsappConsent: body.whatsappConsent === true,
      ip: webFingerprint(req).ip,
    });
  } catch (e) {
    console.error("missed order capture failed", { tenantId: tenant.id, error: e });
  }
  return new NextResponse(null, { status: 204 });
}
